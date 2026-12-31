import { noExactWork } from "./orchestration-v2/testkit/ProviderSessionManagerFixtures.ts";
import * as GatewayCredentials from "./gateway/GatewayCredentials.ts";
import * as ModelGateway from "./gateway/ModelGateway.ts";
import * as LibraryTransfer from "./library/LibraryTransfer.ts";
import * as LibraryManagement from "./library/LibraryManagement.ts";
import * as LibrarySources from "./library/LibrarySources.ts";
import * as ProjectSetupService from "./project/ProjectSetupService.ts";
import * as ActivePrompts from "./provider/ActivePrompts.ts";
import * as SkillInventory from "./provider/SkillInventory.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read the repository's test certificate fixture.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercise the Node TLS upgrade path.
import * as NodeHttps from "node:https";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Ops from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  AuthSourceControlWriteScope,
  AuthStandardClientScopes,
  SkillInventoryPage,
  AuthSettingsWriteScope,
  ClientServerSettingsPatch,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  CommandId,
  EnvironmentId,
  EventId,
  GatewayMutation,
  GitManagerError,
  VcsProcessSpawnError,
  MessageId,
  ProjectId,
  ServerConfigStreamEvent,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  SourceControlRepositoryError,
  ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTasksError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsServerReadProviderInventoryRpc,
  WsSubscribeServerConfigRpc,
  OrchestrationV2ThreadStreamItem,
  type AuthAccessStreamEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ServerConfig,
  type ServerProvider,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import * as Deferred from "effect/Deferred";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as Ws from "./ws.ts";
import { RpcGroup, RpcMessage, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";

import * as AssetSigner from "./assets/AssetSigner.ts";
import { idleThreadProjection, liveThreadShell } from "./mcp/McpToolAccess.testkit.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as PiDurableProviderManagement from "./provider/PiDurableProviderManagement.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { makeDpopKey } from "./auth/dpop.testkit.ts";
import * as TeamHostAccess from "./cloud/TeamHostAccess.ts";
import {
  layerTeamHostAuthFixture,
  makeTeamRelay,
  TEAM_ENROLLMENT_ID,
  TEAM_HOST_ORIGIN,
  TEAM_LINK_TEAM_ID,
  TEAM_LINK_TEAM_NAME,
  TEAM_RELAY_ISSUER,
  FIXTURE_UPLOAD_URL,
} from "./cloud/TeamHostAccess.testkit.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ScratchThreadPromotion from "./project/ScratchThreadPromotion.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ThreadToolsService from "./orchestration-v2/ThreadToolsService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as ThreadContextFiles from "./orchestration-v2/ThreadContextFiles.ts";
import * as ThreadInstructions from "./orchestration-v2/ThreadInstructions.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import { RemoteComposerStopService } from "./orchestration-v2/RemoteComposerStopService.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import { layerThreadTasksForRoutes, layerUpperSkills } from "./server.ts";
import { layerThreadTaskStopRuntime } from "./orchestration-v2/runtimeLayer.ts";
import {
  makeExactWorkAdapter,
  mountExactTurn,
} from "./orchestration-v2/testkit/ThreadTasksFixtures.ts";
import * as ThreadTasksService from "./orchestration-v2/ThreadTasksService.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  peerAdmissionSentinel,
  runBirthWithPeerAdmission,
} from "./orchestration-v2/testkit/PeerAdmissionFixtures.ts";
import * as ThreadTaskStopService from "./orchestration-v2/ThreadTaskStopService.ts";
import { ThreadTaskStopStore } from "./orchestration-v2/ThreadTaskStopStore.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as AuthSessions from "./persistence/AuthSessions.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as TeamHostEnrollments from "./persistence/TeamHostEnrollments.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as PackageLibrary from "./library/PackageLibrary.ts";
import * as GitSkillExcludes from "./skills/GitSkillExcludes.ts";
import * as SkillMutationTarget from "./skills/SkillMutationTarget.ts";
import * as SkillMutationWorker from "./skills/SkillMutationWorker.ts";
import * as SkillOperationExecutor from "./skills/SkillOperationExecutor.ts";
import * as SkillOperationJournal from "./skills/SkillOperationJournal.ts";
import * as SkillOperationReviews from "./skills/SkillOperationReviews.ts";
import * as SkillOperationStartup from "./skills/SkillOperationStartup.ts";
import * as SkillPlacementOperations from "./skills/SkillPlacementOperations.ts";
import * as SkillPlacementStore from "./skills/SkillPlacementStore.ts";
import * as SkillSetup from "./skills/skillSetup.ts";
import {
  FULL_SCOPES,
  isSupportedPosixHost,
  makeSetupHarness,
  PRIMARY_PROJECT_ID,
} from "./skills/skillSetup.fixture.ts";
import {
  layerWsRpc,
  resolveOpenDiscoveryForConfig,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
  withLateConfigDiscovery,
} from "./ws.ts";

const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({ availableEditors: [], settings: {}, ...fields }) as unknown as ServerConfig;

const settingsUpdated = (settings: object): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsUpdated",
  payload: { settings: settings as ServerConfig["settings"] },
});

it.effect("resends late editors without rolling back updates already sent", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const events = yield* withLateConfigDiscovery(
      snapshotConfig({ settings: { enableProviderUpdateChecks: true } as never }),
      Stream.make(settingsUpdated({ enableProviderUpdateChecks: false })),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () =>
          Deferred.await(settingsSent).pipe(Effect.as("file-explorer" as const)),
      },
      { resolveTargets: () => Effect.succeed([]) },
      { resolve: () => Effect.succeed([]) },
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const [first, second] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(first?.type, "settingsUpdated");
    assert.equal(second?.type, "snapshot");
    if (second?.type === "snapshot") {
      assert.deepEqual(second.config.availableEditors, ["file-manager"]);
      assert.equal(second.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(second.config.settings, { enableProviderUpdateChecks: false } as never);
    }
  }),
);

it.effect.each([{ stopBeforeDelivery: false }, { stopBeforeDelivery: true }])(
  "projects Skills readiness against current config and admission (stop=$stopBeforeDelivery)",
  ({ stopBeforeDelivery }) =>
    Effect.gen(function* () {
      const queued = yield* Deferred.make<{ type: "skillPlacementReady" }>();
      const settings = { enableProviderUpdateChecks: false };
      let admissionOpen = true;
      yield* Deferred.succeed(queued, { type: "skillPlacementReady" } as const);
      const liveUpdates = Stream.concat(
        Stream.make(settingsUpdated(settings)),
        Stream.fromEffect(Deferred.await(queued)),
      );
      const events = yield* withLateConfigDiscovery(
        snapshotConfig({ settings: { enableProviderUpdateChecks: true } as never }),
        liveUpdates,
        {
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        },
        { resolveTargets: () => Effect.succeed([]) },
        { resolve: () => Effect.succeed([]) },
        () => admissionOpen,
      ).pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "settingsUpdated" && stopBeforeDelivery) admissionOpen = false;
          }),
        ),
        Stream.runCollect,
      );
      assert.deepEqual(events[0], settingsUpdated(settings));
      assert.lengthOf(events, stopBeforeDelivery ? 1 : 2);
      if (!stopBeforeDelivery) {
        assert.deepNestedInclude(events[1], {
          type: "snapshot",
          "config.settings.enableProviderUpdateChecks": false,
          "config.skillPlacementOps": 1,
        });
      }
    }),
);

it.effect("resends a reveal kind and remote targets that outlast the snapshot timeout", () =>
  Effect.gen(function* () {
    const targets = [{ kind: "mdns" as const, host: "test.local" }];
    const finishDiscovery = yield* Deferred.make<typeof targets>();
    const collecting = yield* withLateConfigDiscovery(
      snapshotConfig({ availableEditors: ["file-manager"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
      },
      { resolveTargets: () => Deferred.await(finishDiscovery) },
      { resolve: () => Effect.succeed([]) },
    ).pipe(Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("6 seconds");
    yield* Deferred.succeed(finishDiscovery, targets);
    const events = yield* Fiber.join(collecting);

    const [late, remote] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.shellRevealInFileManagerKind, "file-explorer");
    }
    assert.equal(remote?.type, "snapshot");
    if (remote?.type === "snapshot") {
      assert.deepEqual(remote.config.remoteOpenTargets, targets);
      assert.equal(remote.config.shellRevealInFileManagerKind, "file-explorer");
    }
  }),
);

it.effect("runs editor, remote open target and direct endpoint discovery side by side", () =>
  Effect.gen(function* () {
    // Each discovery finishes only once the other two have started, so a
    // config that ran them one after another would never resolve.
    const editorsStarted = yield* Deferred.make<void>();
    const targetsStarted = yield* Deferred.make<void>();
    const endpointsStarted = yield* Deferred.make<void>();
    const startThenAwait = <A>(started: Deferred.Deferred<void>, value: A) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(
          Effect.forEach([editorsStarted, targetsStarted, endpointsStarted], Deferred.await),
        ),
        Effect.as(value),
      );

    const discovery = yield* resolveOpenDiscoveryForConfig({
      editors: startThenAwait(editorsStarted, ["file-manager" as const]),
      fileManagerRevealKind: Effect.succeed("finder" as const),
      remoteOpenTargets: startThenAwait(targetsStarted, []),
      directEndpoints: startThenAwait(endpointsStarted, []),
    });

    assert.deepEqual(discovery, {
      availableEditors: ["file-manager"],
      shellRevealInFileManager: true,
      shellRevealInFileManagerKind: "finder",
      remoteOpenTargets: [],
      directEndpoints: [],
    });
  }),
);

const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
);

it.effect("omits private peer admission from the direct resume replay", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const threadId = ThreadId.make("thread:peer-admission-replay");
    const projection = idleThreadProjection(liveThreadShell(threadId));
    const birth = runBirthWithPeerAdmission(projection.thread);
    const [anchor, admitted] = yield* store.appendAgentEvents({
      commandId: CommandId.make("peer-admission-replay"),
      events: [
        {
          id: EventId.make("peer-admission-anchor"),
          type: "thread.created",
          threadId,
          occurredAt: projection.thread.createdAt,
          payload: projection.thread,
        },
        birth,
      ],
    });
    assert.isDefined(anchor);
    assert.isDefined(admitted);
    const stored = Option.getOrThrow(
      yield* store
        .readAgentEvents({
          threadId,
          afterSequence: anchor.sequence,
        })
        .pipe(Stream.runHead),
    );
    assert.deepInclude(stored.event, { peerAdmission: birth.peerAdmission });
    const replay = Option.getOrThrow(
      yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: anchor.sequence,
        requestCompletionMarker: true,
      }).pipe(
        Effect.flatMap(Stream.runHead),
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            ensureLegacyTranscript: () => Effect.void,
            getThreadRecords: () => Effect.succeed(projection),
            getThreadSnapshot: () => Effect.die("a replay must not load a snapshot"),
            streamStoredEventsFrom: () => Stream.empty,
          }),
        ),
      ),
    );
    assert.deepInclude(replay, { kind: "event", sequence: admitted.sequence });
    assert.notInclude(JSON.stringify(replay), peerAdmissionSentinel);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("refreshes the policy on an empty direct replay after a project edit", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const thread = idleThreadProjection(liveThreadShell(ThreadId.make("thread:idle-policy"), {}));
    const { projectId } = thread.thread;
    const saved = yield* settings.updateSettings({
      projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
    });
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: thread.thread.id,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runHead),
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          ensureLegacyTranscript: () => Effect.void,
          getThreadRecords: () => Effect.succeed(thread),
          getThreadSnapshot: () => Effect.die("an idle replay must not load a snapshot"),
          streamStoredEventsFrom: () => Stream.empty,
        }),
      ),
    );
    assert.deepEqual(Option.getOrUndefined(items), {
      kind: "synchronized",
      contextPolicyUpdate: {
        projectId,
        effectiveContextPolicy: {
          key: {
            source: "project",
            projectId,
            revision: saved.projectSettingsOverrides[projectId]!.contextPolicyRevision!,
          },
          policy: { mode: "off" },
        },
      },
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("streams the owning project's context policy in a Team Host view", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const threadId = ThreadId.make("thread:team-policy");
    const original = idleThreadProjection(liveThreadShell(threadId, {}));
    const projectId = ProjectId.make("project:team-destination");
    const saved = yield* settings.updateSettings({
      projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
    });
    const updates = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
    const projection = {
      ...original,
      effectiveContextPolicy: { key: { source: "baseline" } },
    } as const;
    const stream = yield* subscribeOrchestrationV2Thread(
      { threadId, acceptBoundedSnapshot: true, requestCompletionMarker: true },
      true,
    ).pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshotWindow: () =>
            Effect.succeed({ schemaVersion: 2, snapshotSequence: 1, projection }),
          streamStoredEventsFrom: () => Stream.fromQueue(updates),
        }),
      ),
    );
    yield* stream.pipe(
      Stream.runForEach((item) => Queue.offer(received, item)),
      Effect.forkScoped({ startImmediately: true }),
    );
    assert.include(yield* Queue.take(received), { kind: "snapshot" });
    assert.deepEqual(yield* Queue.take(received), { kind: "synchronized" });
    const rename = {
      sequence: 2,
      commandId: null,
      event: {
        id: EventId.make("event:team-rename"),
        type: "thread.metadata-updated",
        threadId,
        payload: { ...projection.thread, title: "Renamed" },
        occurredAt: DateTime.makeUnsafe(0),
      },
    } satisfies OrchestrationV2StoredEvent;
    yield* Queue.offer(updates, rename);
    assert.deepEqual(yield* Queue.take(received), {
      kind: "event",
      sequence: rename.sequence,
      event: rename.event,
    });
    yield* Queue.offer(updates, {
      sequence: 3,
      commandId: null,
      event: {
        id: EventId.make("event:team-policy"),
        type: "thread.metadata-updated",
        threadId,
        payload: { ...projection.thread, projectId },
        occurredAt: DateTime.makeUnsafe(0),
      },
    });
    assert.deepNestedInclude(yield* Queue.take(received), {
      kind: "event",
      sequence: 3,
      effectiveContextPolicy: {
        key: {
          source: "project",
          projectId,
          revision: saved.projectSettingsOverrides[projectId]!.contextPolicyRevision!,
        },
        policy: { mode: "off" },
      },
    });
    yield* settings.updateSettings({
      projectContextDefaults: { [projectId]: { contextPolicy: null } },
    });
    assert.deepEqual(yield* Queue.take(received), {
      kind: "synchronized",
      contextPolicyUpdate: {
        projectId,
        effectiveContextPolicy: { key: { source: "baseline" } },
      },
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("uses thread metadata committed during the replay's initial row read", () =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threadId = ThreadId.make("thread:resume-move");
    const original = idleThreadProjection(liveThreadShell(threadId));
    const projectId = ProjectId.make("project:resume-destination");
    const saved = yield* settings.updateSettings({
      projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
    });
    const move = {
      id: EventId.make("event:resume-move"),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: DateTime.makeUnsafe(0),
      payload: { ...original.thread, projectId },
    } satisfies OrchestrationV2DomainEvent;
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        ),
      ),
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          ensureLegacyTranscript: () => Effect.void,
          getThreadRecords: () =>
            events.appendAgentEvents({ events: [move] }).pipe(Effect.as(original), Effect.orDie),
          streamStoredEventsFrom: (input) => events.readAgentEvents(input).pipe(Stream.orDie),
        }),
      ),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      ["event", "synchronized"],
    );
    assert.deepEqual(items[1], {
      kind: "synchronized",
      contextPolicyUpdate: {
        projectId,
        effectiveContextPolicy: {
          key: {
            source: "project",
            projectId,
            revision: saved.projectSettingsOverrides[projectId]!.contextPolicyRevision!,
          },
          policy: { mode: "off" },
        },
      },
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = {
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationProjectShell;
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({ kind: item.kind as string, sequence: item.sequence })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        getThreadRecords: () => Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (
          input: Parameters<
            ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
          >[0],
        ) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store
            .streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 })
            .pipe(Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event));
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getThreadRecords: () => Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: ProjectId.make("project:group"),
    } as unknown as OrchestrationProjectShell;

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail("batch failed")
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", now)],
                  });
            }),
          getThreadShell: (threadId: string) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? now : null);
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell resume keeps a repeated unpin receipt from a later replay batch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const threadId = ThreadId.make("thread:unpin-replay");
    const payload = `{"id":"${threadId}","projectId":"project:unpin-replay","title":"Unpin",
      "createdBy":"user","creationSource":"web","providerInstanceId":"codex","branch":null,
      "modelSelection":{"instanceId":"codex","model":"default"},"worktreePath":null,
      "runtimeMode":"full-access","interactionMode":"default","activeProviderThreadId":null,
      "lineage":{"parentThreadId":null,"relationshipToParent":null,"rootThreadId":"${threadId}"},
      "forkedFrom":null,"createdAt":"${now}","updatedAt":"${now}","archivedAt":null,
      "deletedAt":null,"settledOverride":null,"settledAt":null,"lastVisitedAt":null}`;
    const sequences = yield* Effect.forEach(
      Array.from({ length: 514 }, (_, version) => version),
      (version) =>
        sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`unpin-replay:${version}`}, 'thread', ${threadId}, ${version}, 'thread.unpinned',
          ${now}, 'user', ${payload}, '{}', 2
        ) RETURNING sequence
      `.pipe(Effect.map(([row]) => row!.sequence)),
    );
    const shell = { id: threadId, archivedAt: null } as unknown as OrchestrationV2ThreadShell;
    const items = yield* subscribeOrchestrationV2Shell({
      afterSequence: sequences[0]!,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        ),
      ),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        getThreadShell: () => Effect.succeed(shell),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedNone,
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.flatMap((item) => (item.kind === "thread.updated" ? [item.sequence] : [])),
      [sequences[512], sequences[513]],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ] as ReadonlyArray<OrchestrationV2StoredEvent>);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadRecords: () => Effect.succeed(idleThreadProjection(liveThreadShell(threadId))),
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      live.length,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell enrichment loads only projects at refreshed workspace roots", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.make;
    const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    const at = "2026-10-27T00:00:00.000Z";
    const workspaceRoot = "/tmp/enrichment-refresh";
    const ids = Array.from({ length: 64 }, (_, index) =>
      ProjectId.make(`project:enrichment:${index}`),
    );
    for (const [index, projectId] of ids.entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: EventId.make(`event:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: projectId,
          workspaceRoot: index < 2 ? workspaceRoot : `${workspaceRoot}/${index}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }

    const rowsRead: Array<number> = [];
    const unresolved = {
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    };
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...projects,
        listShells: (options) =>
          projects
            .listShells(options)
            .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
      }),
      Effect.provideService(
        ProjectService.ProjectService,
        {} as ProjectService.ProjectService["Service"],
      ),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
        getAvailable: () => Effect.succeed(unresolved),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    const [refresh] = yield* stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? PubSub.publish(changes, {
              workspaceRoot,
              repositoryIdentityResolved: true,
              enrichment: { ...unresolved, repositoryIdentityResolved: true },
            }).pipe(Effect.andThen(TestClock.adjust("25 millis")))
          : Effect.void,
      ),
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.isDefined(refresh);
    assert.deepEqual(
      refresh.snapshot.projects.map((project) => project.id),
      ids.slice(0, 2),
    );
    assert.deepEqual(refresh.resolvedRepositoryIdentityRoots, [workspaceRoot]);
    assert.deepEqual(rowsRead, [64, 2], "startup and refresh project rows read");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
    ) =>
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(parent ?? id),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveShellIndex: () =>
            Effect.succeed(
              threads.map((thread) => ({
                ...thread,
                pinnedAt: null,
                snoozedUntil: null,
                mayBeLive: thread.activityRunStatus !== null,
                hasRemoteTasks: thread.id.startsWith("remote-"),
              })),
            ),
          readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.succeed(
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: threads.filter(
                  (thread) => options?.threadIds?.includes(thread.id) ?? true,
                ),
                archivedThreads: [],
              }),
            ),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "old", "remote-parent", "remote-child-parent"],
    );
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      ["parent", "live", ...recent, "remote-parent", "remote-child-parent"],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 2 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(GatewayCredentials.GatewayCredentials)({
    configuredVendors: () => Effect.succeed([]),
    subscribeChanges: Effect.succeed(Stream.empty),
  }),
  ModelGateway.layer,
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectSetupService.ProjectSetupService)({}),
  ActivePrompts.layerEmpty,
  SkillInventory.layerEmpty,
  Layer.mock(SkillPlacementOperations.SkillPlacementOperations)({}),
  Layer.mock(SkillOperationExecutor.SkillOperationExecutor)({ isAdmissionOpen: () => false }),
  Layer.succeed(SkillOperationStartup.SkillOperationReadiness, {
    current: Effect.succeed("unavailable" as const),
    awaitReady: Effect.succeed("unavailable" as const),
  }),
  Layer.mock(SkillOperationReviews.SkillOperationReviews)({
    hold: () => undefined,
    release: () => Effect.undefined,
  }),
  Layer.mock(LibraryManagement.LibraryManagement)({
    releaseSkillSummaryIndexes: () => Effect.void,
  }),
  Layer.mock(LibraryTransfer.LibraryTransfer)({}),
  Layer.mock(LibrarySources.LibrarySources)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(PiDurableProviderManagement.PiDurableProviderManagement)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)(noExactWork),
  Layer.mock(ThreadToolsService.ThreadToolsService)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(ThreadContextFiles.ThreadContextFiles)({}),
  Layer.mock(ThreadInstructions.ThreadInstructions)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(ThreadTasksService.ThreadTasksService)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerSocketFixture = Layer.mergeAll(
  layerUnusedConfigRpcServices,
  Layer.mock(ServerBrowser.ServerBrowser)({ profileReporter: Effect.succeed(() => Effect.void) }),
  Layer.mock(AnalyticsService.AnalyticsService)({ recordOwners: () => Effect.void }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: process.cwd() }),
  Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(ExternalLauncher.ExternalLauncher)({}),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
  Layer.mock(DirectEndpoints.DirectEndpoints)({}),
  Layer.mock(VcsProcess.VcsProcess)({
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: "No VCS commands in the socket fixture",
        }),
      ),
  }),
  ProviderInstallationGate.layer,
  FetchHttpClient.layer,
);

it.effect.each([
  { scopes: [AuthOrchestrationReadScope], withheld: true },
  { scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope], withheld: false },
])(
  "context files gate host entries on filesystem read (withheld=$withheld)",
  ({ scopes, withheld }) =>
    Effect.gen(function* () {
      const contextFile = (scope: string, path: string) => ({
        scope,
        path,
        applicability: "expected",
        sizeBytes: 12,
        truncated: false,
        skipped: false,
        ruleUnknown: true,
      });
      const cwd = "/fixture/workspace";
      const workspaceFile = contextFile("cwd", `${cwd}/AGENTS.md`);
      const hostFiles = [
        contextFile("user", "~/.codex/AGENTS.md"),
        contextFile("system", "/fixture/system/AGENTS.md"),
      ];
      const dependencies = Layer.mergeAll(
        layerSocketFixture,
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(ThreadContextFiles.ThreadContextFiles)({
          list: (_, options) =>
            Effect.succeed({
              driver: ProviderDriverKind.make("codex"),
              cwd,
              ruleUnknown: true,
              truncated: false,
              hostEntriesWithheld: options?.includeHostEntries !== true,
              files: options?.includeHostEntries ? [...hostFiles, workspaceFile] : [workspaceFile],
            }),
        }),
      );
      const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("context-files-scope-test"),
              subject: "context-files-scope-test",
              method: "browser-session-cookie",
              scopes,
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(dependencies), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      const result = yield* client[WS_METHODS.threadContextFilesList]({
        threadId: ThreadId.make("context-files-scope-test"),
      });
      assert.equal(result.hostEntriesWithheld, withheld);
      assert.deepEqual(result.files, withheld ? [workspaceFile] : [...hostFiles, workspaceFile]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

const placementConfigServices = Layer.mergeAll(
  Layer.mock(ExternalLauncher.ExternalLauncher)({
    resolveAvailableEditors: () => Effect.succeed([]),
    resolveFileManagerRevealKind: () => Effect.undefined,
  }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
    streamChanges: Stream.never,
  }),
  Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({ resolveTargets: () => Effect.succeed([]) }),
  Layer.mock(DirectEndpoints.DirectEndpoints)({
    resolveAvailable: () => Effect.succeed([]),
    resolve: () => Effect.succeed([]),
  }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: process.cwd(),
    scratchRoot: Effect.succeedNone,
  }),
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    getDescriptor: () =>
      Effect.succeed({
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "config-test-session",
      }),
  }),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("placement-config"),
      label: "Placement config fixture",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
);

it.effect.each([
  { connection: "dev", method: "browser-session-cookie", subject: "reusable-dev-token-child" },
  { connection: "desktop", method: "bearer-access-token", subject: "desktop-bootstrap" },
  { connection: "direct", method: "browser-session-cookie", subject: "one-time-token" },
  {
    connection: "Connect",
    method: "dpop-access-token",
    subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
    proofKeyThumbprint: "fixture-connect",
  },
  {
    connection: "managed tunnel",
    method: "dpop-access-token",
    subject: "one-time-token",
    proofKeyThumbprint: "fixture-tunnel",
  },
  { connection: "unavailable", method: "browser-session-cookie", subject: "one-time-token" },
] as const)(
  "samples Skills admission for Get, initial Subscribe and late config ($connection)",
  ({ connection, method, subject, ...binding }) =>
    Effect.gen(function* () {
      type Settled = "ready" | "unavailable";
      const startup = yield* Deferred.make<Settled>();
      const started = yield* Deferred.make<void>();
      let readiness: "pending" | Settled = "pending";
      let admissionOpen = false;
      const base = Layer.mergeAll(layerSocketFixture, placementConfigServices, layerConfigSources);
      const rpc = layerWsRpc(
        {
          ...binding,
          sessionId: AuthSessionId.make("placement-config"),
          method,
          subject,
          scopes: AuthStandardClientScopes,
        },
        {},
        ServerBrowser.ServerBrowser.of({} as never),
        () => Effect.void,
        { secretReferences: true },
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SkillOperationExecutor.SkillOperationExecutor)({
              isAdmissionOpen: () => admissionOpen,
            }),
            Layer.succeed(SkillOperationStartup.SkillOperationReadiness, {
              current: Effect.sync(() => readiness),
              awaitReady: Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(startup)),
              ),
            }),
          ),
        ),
        Layer.provide(base),
        Layer.merge(RpcAuthorization.layer(AuthStandardClientScopes)),
      );
      const rpcContext = yield* Layer.build(rpc);
      const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(Effect.provideContext(rpcContext));
      const get = client[WS_METHODS.serverGetConfig];
      const subscribe = () =>
        client[WS_METHODS.subscribeServerConfig]({}).pipe(
          Stream.map((event) => decodeConfigEvent(encodeConfigEvent(event))),
        );
      assert.notProperty(yield* get({}), "skillPlacementOps");
      const events = yield* Stream.toQueue(subscribe(), { capacity: "unbounded" });
      const initial = yield* Queue.take(events);
      if (initial.type !== "snapshot") throw new Error("Missing initial config snapshot");
      assert.notProperty(initial.config, "skillPlacementOps");
      yield* Deferred.await(started);
      const settled = connection === "unavailable" ? "unavailable" : "ready";
      readiness = settled;
      admissionOpen = settled === "ready";
      yield* Deferred.succeed(startup, settled);
      if (settled === "ready") {
        assert.deepNestedInclude(yield* Queue.take(events), { "config.skillPlacementOps": 1 });
        assert.propertyVal(yield* get({}), "skillPlacementOps", 1);
      } else {
        assert.notProperty(yield* get({}), "skillPlacementOps");
      }
      const firstAfterSettlement = Option.getOrThrow(yield* Stream.runHead(subscribe()));
      if (firstAfterSettlement.type !== "snapshot") throw new Error("Missing config snapshot");
      assert.equal(
        firstAfterSettlement.config.skillPlacementOps,
        settled === "ready" ? 1 : undefined,
      );

      yield* client[WS_METHODS.serverUpdateSettings]({ patch: { defaultAutoPull: true } });
      assert.deepInclude(yield* Queue.take(events), { type: "settingsUpdated" });
      admissionOpen = false;
      assert.notProperty(yield* get({}), "skillPlacementOps");
      const firstAfterStop = Option.getOrThrow(yield* Stream.runHead(subscribe()));
      assert.deepInclude(firstAfterStop, { type: "snapshot" });
      if (firstAfterStop.type !== "snapshot") throw new Error("Missing config snapshot");
      assert.notProperty(firstAfterStop.config, "skillPlacementOps");
    }),
);

const encodeSocketFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeGatewayMutation = Schema.encodeSync(GatewayMutation);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);
const decodeConfigEvent = Schema.decodeSync(ServerConfigStreamEvent);
const decodeSocketFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeSocketExit = Schema.decodeUnknownSync(
  Schema.Struct({
    exit: Schema.Struct({ _tag: Schema.String, value: Schema.optionalKey(Schema.Unknown) }),
  }),
);

it.effect("publishes gateway key presence through settings changes and all key writes", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    let secretReads = 0;
    const secretStore = Layer.mock(ServerSecretStore.ServerSecretStore)({
      has: (slot) => Effect.sync(() => stored.has(slot)),
      get: (slot) =>
        Effect.sync(() => {
          secretReads++;
          return Option.fromNullishOr(stored.get(slot));
        }),
      set: (slot, bytes) => Effect.sync(() => void stored.set(slot, bytes)),
      remove: (slot) => Effect.sync(() => void stored.delete(slot)),
    });
    const composerEnabled = yield* Ref.make(false);
    const startup = yield* ServerRuntimeStartup.makeCommandGate;
    const configRpcServices = Layer.mergeAll(
      layerSocketFixture,
      Layer.succeed(ServerEnvironment.PeerComposerStopGate, { enabled: Ref.get(composerEnabled) }),
      Layer.mock(RemoteComposerStopService)({
        dispatch: () => Effect.fail(new ThreadTasksError({ reason: "unavailable" })),
        subscribe: () => Stream.fail(new ThreadTasksError({ reason: "unavailable" })),
      }),
      Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
        ...startup,
        markHttpListening: Effect.void,
      }),
      Layer.mock(LibraryManagement.LibraryManagement)({
        releaseSkillSummaryIndexes: () => Effect.void,
        supportsThreadCheckout: true,
      }),

      Layer.fresh(layerConfigSources),
      GatewayCredentials.layer.pipe(Layer.provide(secretStore)),
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        streamChanges: Stream.never,
      }),
      Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({ resolveTargets: () => Effect.succeed([]) }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolveAvailable: () => Effect.succeed([]),
        resolve: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: process.cwd(),
        scratchRoot: Effect.succeedNone,
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("gateway-config-test"),
          label: "Gateway config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false, modelGatewayPresets: true },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const scopes = [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthProvidersManageScope,
      AuthSettingsWriteScope,
    ];
    const rpcContext = yield* Layer.build(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("gateway-config-test"),
          subject: "gateway-config-test",
          method: "browser-session-cookie",
          scopes,
        },
        {},
        {} as ServerBrowser.ServerBrowser["Service"],
        () => Effect.void,
        { secretReferences: true, trustedGatewayKeyTransport: true },
      ).pipe(Layer.provide(configRpcServices), Layer.merge(RpcAuthorization.layer(scopes))),
    );
    const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(Effect.provideContext(rpcContext));
    const events = yield* client[WS_METHODS.subscribeServerConfig]({}).pipe(
      Stream.map((event) => decodeConfigEvent(encodeConfigEvent(event))),
      Stream.toQueue({ capacity: "unbounded" }),
    );
    const snapshot = yield* Queue.take(events);
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial config");
    assert.deepInclude(snapshot.config, {
      modelGatewayConfiguredVendors: [],
      librarySkillSummaries: 1,
      libraryCheckoutThreadInspect: 1,
    });
    assert.equal(secretReads, 0);

    const optedIn = client[WS_METHODS.subscribeServerConfig]({
      acceptRemoteComposerStop: true,
    }).pipe(Stream.filter((frame) => frame.type === "snapshot"));
    const withoutComposer = Option.getOrThrow(yield* Stream.runHead(optedIn));
    assert.deepEqual(encodeConfigEvent(withoutComposer), encodeConfigEvent(snapshot));
    yield* Ref.set(composerEnabled, true);
    const duringStartup = yield* Stream.toQueue(optedIn, { capacity: "unbounded" });
    const initial = yield* Queue.take(duringStartup);
    assert.isUndefined(initial.config.environment.capabilities.remoteComposerStopReadV1);
    yield* startup.signalCommandReady;
    const readyConfig = yield* Queue.take(duringStartup);
    assert.isTrue(readyConfig.config.environment.capabilities.remoteComposerStopReadV1);
    const readyOptIn = Option.getOrThrow(yield* Stream.runHead(optedIn));
    const readyLegacy = Option.getOrThrow(
      yield* Stream.runHead(
        client[WS_METHODS.subscribeServerConfig]({}).pipe(
          Stream.filter((frame) => frame.type === "snapshot"),
        ),
      ),
    );
    assert.isTrue(readyOptIn.config.environment.capabilities.remoteComposerStopReadV1);
    assert.deepEqual(encodeConfigEvent(readyLegacy), encodeConfigEvent(snapshot));

    yield* Ref.set(composerEnabled, false);
    const stop = {
      threadId: ThreadId.make("gateway-config-test"),
      commandId: CommandId.make("gate-off-composer-stop"),
    };
    const dispatchError = yield* client[
      ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop
    ]({
      ...stop,
      type: "thread.stop",
      remoteStopMode: "guarded",
    }).pipe(Effect.flip);
    assert.deepInclude(dispatchError, { _tag: "ThreadTasksError", reason: "unsupported" });
    const subscribeError = yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop](
      stop,
    ).pipe(Stream.runHead, Effect.flip);
    assert.deepInclude(subscribeError, { _tag: "ThreadTasksError", reason: "unsupported" });

    const settings = yield* client[WS_METHODS.serverUpdateSettings]({
      patch: decodeClientSettingsPatch({
        defaultAutoPull: true,
        modelGatewayConfiguredVendors: ["glm"],
      }),
    });
    assert.isTrue(settings.defaultAutoPull);
    assert.notProperty(settings, "modelGatewayConfiguredVendors");
    assert.deepInclude(yield* client[WS_METHODS.serverGetConfig]({}), {
      modelGatewayConfiguredVendors: [],
    });
    assert.equal(secretReads, 0);
    const genericUpdate = yield* Queue.take(events);
    assert.equal(genericUpdate.type, "settingsUpdated");
    if (genericUpdate.type === "settingsUpdated") {
      assert.notProperty(genericUpdate.payload, "modelGatewayConfiguredVendors");
    }

    const configure = client[WS_METHODS.serverConfigureModelGateway];
    const key = Redacted.make("fixture-key");
    const { instanceId } = yield* configure({
      operation: "createPreset",
      harness: "codex",
      preset: "kimi",
      label: "Codex · Kimi",
      key,
    });
    const nextPresence = Stream.fromQueue(events).pipe(
      Stream.filter(
        (event) =>
          event.type === "settingsUpdated" &&
          Object.hasOwn(event.payload, "modelGatewayConfiguredVendors"),
      ),
      Stream.runHead,
    );
    assert.deepNestedInclude(Option.getOrThrow(yield* nextPresence), {
      "payload.modelGatewayConfiguredVendors": ["kimi"],
    });
    yield* configure({ operation: "replaceVendorKey", vendor: "glm", key });
    assert.deepNestedInclude(Option.getOrThrow(yield* nextPresence), {
      "payload.modelGatewayConfiguredVendors": ["kimi", "glm"],
    });
    yield* configure({ operation: "replaceVendorKey", vendor: "kimi", key });
    assert.deepNestedInclude(Option.getOrThrow(yield* nextPresence), {
      "payload.modelGatewayConfiguredVendors": ["kimi", "glm"],
    });
    assert.isDefined(instanceId);
    yield* configure({ operation: "removePreset", instanceId: instanceId! });
    const retained = yield* client[WS_METHODS.serverGetConfig]({});
    assert.notProperty(retained.settings.providerInstances, instanceId!);
    assert.deepInclude(retained, { modelGatewayConfiguredVendors: ["kimi", "glm"] });
    yield* configure({ operation: "clearVendorKey", vendor: "kimi" });
    assert.deepNestedInclude(Option.getOrThrow(yield* nextPresence), {
      "payload.modelGatewayConfiguredVendors": ["glm"],
    });
    assert.equal(secretReads, 4);
  }),
);

it.live.each([
  { transport: "non-loopback plaintext", remotePeer: true, allowed: false },
  { transport: "direct TLS", remotePeer: true, tls: true, allowed: true },
  { transport: "direct loopback", allowed: true },
  { transport: "loopback proxy over HTTP", forwardedProto: "http", allowed: false },
  { transport: "loopback proxy over HTTPS", forwardedProto: "https", allowed: true },
  {
    transport: "loopback proxy reporting HTTP over a TLS origin connection",
    tls: true,
    forwardedProto: "http",
    allowed: false,
  },
  {
    transport: "non-loopback plaintext with forwarded HTTPS",
    remotePeer: true,
    forwardedProto: "https",
    allowed: false,
  },
])(
  "applies the gateway key transport policy over $transport",
  ({ remotePeer, tls, forwardedProto, allowed }) =>
    Effect.gen(function* () {
      const createServer = () => {
        const server = tls
          ? NodeHttps.createServer({
              key: NodeFS.readFileSync(
                new URL("./peer/fixtures/localhost-key.pem", import.meta.url),
              ),
              cert: NodeFS.readFileSync(
                new URL("./peer/fixtures/localhost-cert.pem", import.meta.url),
              ),
            })
          : NodeHttp.createServer();
        if (remotePeer) {
          // Keep the listener local while exercising what the transport sees for a remote peer.
          server.prependListener("upgrade", (request: NodeHttp.IncomingMessage) => {
            Object.defineProperty(request.socket, "remoteAddress", { value: "192.0.2.10" });
          });
        }
        return server;
      };
      const services = Layer.mergeAll(
        layerSocketFixture,
        Layer.mock(GatewayCredentials.GatewayCredentials)({ update: () => Effect.void }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("gateway-transport-test"),
              subject: "one-time-token",
              method: "bearer-access-token",
              scopes: AuthStandardClientScopes,
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "gateway-transport-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const { address } = Context.get(context, HttpServer.HttpServer);
      if (address._tag === "UnixPathAddress") throw new Error("Expected a TCP address.");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${tls ? "wss" : "ws"}://127.0.0.1:${address.port}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
              {
                rejectUnauthorized: false,
                ...(forwardedProto === undefined
                  ? {}
                  : { headers: { "x-forwarded-proto": forwardedProto } }),
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      const frame = yield* Effect.promise(
        () =>
          new Promise<unknown>((resolve, reject) => {
            socket.once("error", reject);
            socket.once("message", (data) => resolve(decodeSocketFrame(data.toString())));
            socket.once("open", () => {
              socket.send(
                encodeSocketFrame({
                  _tag: "Request",
                  id: "configure",
                  tag: WS_METHODS.serverConfigureModelGateway,
                  payload: encodeGatewayMutation({
                    operation: "replaceVendorKey",
                    vendor: "glm",
                    key: Redacted.make(SecureRandom.uuidV4Unsafe()),
                  }),
                  headers: [],
                }),
              );
            });
          }),
      );
      assert.equal(decodeSocketExit(frame).exit._tag, allowed ? "Success" : "Failure");
      if (!allowed) {
        assert.nestedPropertyVal(frame, "exit.cause[0].error._tag", "GatewayConfigurationError");
        assert.nestedPropertyVal(frame, "exit.cause[0].error.reason", "insecure-transport");
      }
    }).pipe(Effect.scoped),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", framed: false },
  { subject: "desktop-bootstrap", extensions: "", framed: true },
  { subject: "one-time-token", extensions: "permessage-deflate", framed: false },
  { subject: "cloud-connect", extensions: "permessage-deflate", framed: false },
])(
  "negotiates compression for $subject sessions (framed=$framed)",
  ({ subject, extensions, framed }) =>
    Effect.gen(function* () {
      const services = Layer.mergeAll(
        layerSocketFixture,
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "compression-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${framed ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : ""}`,
              {
                origin: "t3code://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      assert.equal(socket.extensions, extensions);
    }).pipe(Effect.scoped),
);

const PlacementSocketExit = Schema.TaggedStruct("Exit", {
  requestId: Schema.String,
  exit: Schema.Struct({
    _tag: Schema.String,
    value: Schema.optionalKey(Schema.Unknown),
    cause: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
});
const placementSocketExit = Schema.decodeUnknownOption(PlacementSocketExit);
const decodePlacementPreviewResult = Schema.decodeUnknownSync(Ops.SkillOperationPreviewResult);
const decodeInventoryPage = Schema.decodeUnknownSync(SkillInventoryPage);

const openPlacementSocket = (origin: string, token: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<WebSocket>((resolve, reject) => {
          const socket = new WebSocket(
            `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
            { headers: { authorization: `Bearer ${token}` } },
          );
          socket.once("open", () => resolve(socket));
          socket.once("error", reject);
        }),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  ).pipe(
    Effect.map((socket) => {
      let nextId = 0;
      const send = (id: string, tag: string, payload: unknown) =>
        socket.send(encodeSocketFrame({ _tag: "Request", id, tag, payload, headers: [] }));
      const call = (tag: string, payload: unknown) =>
        Effect.promise(
          () =>
            new Promise<(typeof PlacementSocketExit.Type)["exit"]>((resolve, reject) => {
              const id = String(++nextId);
              const onMessage = (data: WebSocket.RawData) => {
                const frame = placementSocketExit(decodeSocketFrame(data.toString()));
                if (Option.isNone(frame) || frame.value.requestId !== id) return;
                socket.off("message", onMessage);
                socket.off("error", reject);
                resolve(frame.value.exit);
              };
              socket.on("message", onMessage);
              socket.once("error", reject);
              send(id, tag, payload);
            }),
        );
      const value = (tag: string, payload: unknown) =>
        Effect.map(call(tag, payload), (exit) => {
          assert.equal(exit._tag, "Success", `${tag}: ${JSON.stringify(exit.cause)}`);
          return exit.value;
        });
      return { socket, send, call, value };
    }),
  );

it.live(
  "mounts real Copy and Link RPCs, replays a durable receipt and transfers only the last socket's held review",
  () =>
    Effect.gen(function* () {
      if (!(yield* isSupportedPosixHost)) return;
      const committed = yield* Deferred.make<Ops.SkillOperationId>();
      const resumeInstall = yield* Deferred.make<void>();
      const ownerLookup = yield* Deferred.make<void>();
      const resumeRemove = yield* Deferred.make<void>();
      const disclosure = yield* Deferred.make<void>();
      const resumeDisclosure = yield* Deferred.make<void>();
      const beforeFreshReserve = yield* Deferred.make<void>();
      const resumeFreshReserve = yield* Deferred.make<void>();
      const resumeInvalidation = yield* Deferred.make<void>();
      const resumeFreshInvalidation = yield* Deferred.make<void>();
      const disconnected = yield* Queue.unbounded<AuthSessionId>();
      const lastClosed = yield* Queue.unbounded<AuthSessionId>();
      const installRequest = Ops.SkillOperationRequestId.make("socket-copy-install");
      const removeRequest = Ops.SkillOperationRequestId.make("socket-copy-remove");
      const freshRequest = Ops.SkillOperationRequestId.make("socket-revoke-before-reserve");
      const reservations = new Map<Ops.SkillOperationRequestId, number>();
      let historyReads = 0;
      let removeLookups = 0;
      const h = yield* makeSetupHarness({
        useRealWorker: true,
        initGit: true,
        readerWorker: true,
        wrapJournal: (journal) => ({
          ...journal,
          listHistoryPage: (input) =>
            Effect.sync(() => historyReads++).pipe(Effect.andThen(journal.listHistoryPage(input))),
          findByRequest: (sessionId, requestId) =>
            Effect.suspend(() =>
              requestId === removeRequest && ++removeLookups === 3
                ? Deferred.succeed(ownerLookup, undefined).pipe(
                    Effect.andThen(Deferred.await(resumeRemove)),
                    Effect.andThen(journal.findByRequest(sessionId, requestId)),
                  )
                : journal.findByRequest(sessionId, requestId),
            ),
          reserve: (input, admission) =>
            (input.requestId === freshRequest
              ? Deferred.succeed(beforeFreshReserve, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeFreshReserve)),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(journal.reserve(input, admission)),
              Effect.tap((result) =>
                result.kind === "reserved" && input.requestId !== null
                  ? Effect.sync(() => {
                      reservations.set(
                        input.requestId!,
                        (reservations.get(input.requestId!) ?? 0) + 1,
                      );
                    }).pipe(
                      Effect.andThen(
                        input.requestId === installRequest
                          ? Deferred.succeed(committed, result.operation.opId).pipe(
                              Effect.andThen(Deferred.await(resumeInstall)),
                            )
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
              ),
            ),
        }),
      });
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [
            resumeInstall,
            resumeRemove,
            resumeDisclosure,
            resumeFreshReserve,
            resumeInvalidation,
            resumeFreshInvalidation,
          ],
          (gate) => Deferred.succeed(gate, undefined),
          { discard: true },
        ),
      );
      const serverConfig = ServerConfigModule.layerTest(h.repository, h.baseDir);
      const sql = Layer.succeed(SqlClient.SqlClient, h.sql);
      const base = Layer.mergeAll(
        sql,
        serverConfig,
        Layer.succeed(HostProcess.HomeDirectory, h.home),
        Layer.succeed(HostProcess.Environment, { HOME: h.home }),
        ServerSecretStore.layer.pipe(Layer.provide(serverConfig)),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("copy-socket-destination")),
        }),
        ManagedPolicy.layerTest(),
      );
      const authContext = yield* Layer.build(EnvironmentAuth.layer.pipe(Layer.provide(base)));
      const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
      const sessions = Context.get(authContext, SessionStore.SessionStore);
      const issue = () => auth.issueSession({ scopes: FULL_SCOPES });
      const issuer = yield* issue();
      const another = yield* issue();
      let discloseSession: AuthSessionId | undefined;
      let proofReads = 0;
      let disclosureProofReads = 0;
      const invalidationGates = new Map([
        [another.sessionId, resumeInvalidation],
        [issuer.sessionId, resumeFreshInvalidation],
      ]);
      const observedStore = SessionStore.SessionStore.of({
        ...sessions,
        proveLiveRpcSession: (binding) =>
          Effect.suspend(() => {
            proofReads++;
            return binding.sessionId === discloseSession && ++disclosureProofReads === 2
              ? Deferred.succeed(disclosure, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeDisclosure)),
                  Effect.andThen(sessions.proveLiveRpcSession(binding)),
                )
              : sessions.proveLiveRpcSession(binding);
          }),
        awaitInvalidation: (...args) =>
          sessions.awaitInvalidation(...args).pipe(
            Effect.tap(() => {
              const gate = invalidationGates.get(args[0]);
              return gate === undefined ? Effect.void : Deferred.await(gate);
            }),
          ),
        markDisconnected: (sessionId) =>
          sessions
            .markDisconnected(sessionId)
            .pipe(Effect.andThen(Queue.offer(disconnected, sessionId)), Effect.asVoid),
      });
      const skillRuntime = Layer.mergeAll(
        Layer.succeed(SkillOperationReviews.SkillOperationReviews, h.reviews),
        Layer.succeed(SkillOperationExecutor.SkillOperationExecutor, h.executor),
        Layer.succeed(SkillOperationStartup.SkillOperationReadiness, {
          current: h.startup.current,
          awaitReady: h.startup.awaitReady,
        }),
        Layer.succeed(SkillOperationJournal.SkillOperationJournal, h.journal),
        Layer.succeed(SkillMutationTarget.SkillMutationTarget, h.target),
        Layer.succeed(SkillSetup.SkillSetup, h.setup),
        Layer.succeed(SkillMutationWorker.SkillMutationWorker, h.worker),
        Layer.succeed(SessionStore.SessionStore, observedStore),
        SkillPlacementStore.SkillPlacementStore.layer,
        ProjectStore.layer,
        PackageLibrary.layer,
        GitSkillExcludes.layer.pipe(Layer.provideMerge(VcsProcess.layer)),
      ).pipe(Layer.provideMerge(base));
      const skillContext = yield* Layer.build(
        SkillPlacementOperations.layer.pipe(
          Layer.provideMerge(layerUpperSkills),
          Layer.provideMerge(skillRuntime),
          Layer.provide(ActivePrompts.layerEmpty),
        ),
      );
      const inventory = Context.get(skillContext, SkillInventory.SkillInventory);
      const detached = yield* Ref.make<
        SkillOperationReviews.SkillInventoryPrivateBinding | undefined
      >(undefined);
      const routeOverrides = Layer.mergeAll(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.succeed(SkillInventory.SkillInventory, {
          ...inventory,
          releaseSession: (sessionId, held) =>
            (sessionId === issuer.sessionId ? Ref.set(detached, held) : Effect.void).pipe(
              Effect.andThen(inventory.releaseSession(sessionId, held)),
            ),
        }),
        Layer.mock(LibraryManagement.LibraryManagement)({
          releaseSkillSummaryIndexes: (sessionId) =>
            Queue.offer(lastClosed, sessionId).pipe(Effect.asVoid),
        }),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
          Layer.provide(routeOverrides),
          Layer.provide(Layer.succeedContext(skillContext)),
          Layer.provide(layerSocketFixture),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* openPlacementSocket(origin, issuer.token);

      const list = WS_METHODS.skillsListOperations;
      assert.equal(
        (yield* socket.call(list, { limit: 0, path: "/fixture/extra" }))._tag,
        "Failure",
      );
      assert.equal(proofReads, 0);
      assert.equal(historyReads, 0);
      assert.deepEqual(yield* socket.value(list, {}), { operations: [], nextCursor: null });
      assert.equal(proofReads, 2);
      assert.equal(historyReads, 1);

      const packageRoot = h.path.join(h.root, "package");
      const markdown = `---
name: socket-copy
description: Socket Copy fixture
---
Fixture body
`;
      yield* h.fs.makeDirectory(h.path.join(packageRoot, "skills", "socket-copy"), {
        recursive: true,
      });
      yield* h.fs.writeFileString(
        h.path.join(packageRoot, "skills", "socket-copy", "SKILL.md"),
        markdown,
      );
      yield* h.fs.writeFileString(
        h.path.join(packageRoot, "t3-package.json"),
        JSON.stringify({
          schemaVersion: 1,
          packageId: "socket-copy-fixture",
          version: "1.0.0",
          components: [{ id: "socket-copy", kind: "skill", path: "skills/socket-copy" }],
        }),
      );
      yield* h.fs.makeDirectory(h.path.join(h.repository, ".agents", "skills"), {
        recursive: true,
      });
      const library = Context.get(skillContext, PackageLibrary.PackageLibrary);
      const { revision } = yield* library.importDirectory({ sourcePath: packageRoot });
      const source = {
        packageId: revision.packageId,
        revisionId: revision.revisionId,
        componentId: "socket-copy",
      };
      const destination = { kind: "registered", projectId: PRIMARY_PROJECT_ID } as const;
      const installAction = { kind: "install-copy", source, destination, leaf: "SocketCopy" };
      const preview = (client: typeof socket, action: unknown) =>
        Effect.map(client.value(WS_METHODS.skillsPreviewOperation, { action }), (value) => {
          const result = decodePlacementPreviewResult(value);
          if (result.kind !== "ready")
            throw new Error(`Expected placement review, got ${result.reason}`);
          return result;
        });
      const apply = WS_METHODS.skillsApplyOperation;
      const forward = yield* preview(socket, installAction);
      const install = {
        reviewId: forward.reviewId,
        requestId: installRequest,
        operationClass: "filesystem",
      };
      socket.send("abandoned-install", apply, install);
      const opId = yield* Deferred.await(committed);
      const durable = yield* h.journal.findByRequest(issuer.sessionId, installRequest);
      assert.deepInclude(durable, { opId, status: "pending" });
      socket.socket.terminate();
      assert.equal(yield* Queue.take(lastClosed), issuer.sessionId);
      yield* Deferred.succeed(resumeInstall, undefined);

      const resumed = yield* openPlacementSocket(origin, issuer.token);
      const receipt = yield* resumed.value(apply, install);
      assert.deepInclude(receipt, { opId, receipt: "existing", status: "applied" });
      assert.deepEqual(yield* resumed.value(apply, install), receipt);
      assert.equal(reservations.get(installRequest), 1);
      assert.include(
        yield* h.fs.readFileString(
          h.path.join(h.repository, ".agents", "skills", "SocketCopy", "SKILL.md"),
        ),
        "Fixture body",
      );
      const forged = yield* resumed.call(apply, { ...install, operationClass: "library" });
      assert.deepEqual(forged.cause, [
        {
          _tag: "Fail",
          error: { _tag: "SkillOperationError", reason: "request-conflict" },
        },
      ]);
      for (const method of [apply, WS_METHODS.skillsApplyUndo]) {
        const spoof = yield* resumed.call(method, {
          ...install,
          operationClass: "library",
          requestId: "unused-spoofed-class",
        });
        assert.deepEqual(spoof.cause, [
          { _tag: "Fail", error: { _tag: "SkillOperationError", reason: "review-invalid" } },
        ]);
      }

      const other = yield* openPlacementSocket(origin, another.token);
      const inverse = yield* other.value(WS_METHODS.skillsPreviewUndo, {
        opId,
        operationClass: "filesystem",
        purpose: "undo",
      });
      assert.deepInclude(inverse, { kind: "ready", direction: "undo" });
      assert.deepNestedInclude(yield* other.value(list, { opId }), { "operations[0].opId": opId });
      discloseSession = another.sessionId;
      const blockedReply = yield* Effect.forkScoped(other.call(list, { opId }));
      yield* Deferred.await(disclosure);
      assert.isTrue(yield* sessions.revoke(another.sessionId));
      yield* Deferred.succeed(resumeDisclosure, undefined);
      const withheld = yield* Fiber.join(blockedReply);
      assert.deepEqual(withheld, {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "SkillOperationError", reason: "stale-grant" } }],
      });
      yield* Deferred.succeed(resumeInvalidation, undefined);
      assert.equal(yield* Queue.take(lastClosed), another.sessionId);

      const placementStore = Context.get(skillContext, SkillPlacementStore.SkillPlacementStore);
      const placement = Option.getOrThrow(
        yield* placementStore.findPlacementByLastOperationId(opId),
      ).placement;
      const target = { kind: "project", projectId: PRIMARY_PROJECT_ID } as const;
      const witness = (client: typeof socket) =>
        Effect.map(client.value(WS_METHODS.skillsListInventory, { target }), (value) => {
          const inventory = decodeInventoryPage(value);
          const row = inventory.rows.find(({ name }) => name === "socket-copy");
          const alias = row?.aliases[0];
          if (!row || !alias) throw new Error("Missing Copy inventory row");
          return {
            snapshotId: inventory.snapshotId,
            copyId: row.copyId,
            aliasId: alias.aliasId,
            checkoutIntent: destination,
          };
        });
      const old = yield* witness(resumed);
      const readBinding = (ref: typeof old) =>
        SkillInventory.readSkillMutationBinding(issuer, ref).pipe(
          Effect.provideContext(skillContext),
        );
      const publicBinding = yield* readBinding(old);
      const otherSocket = yield* openPlacementSocket(origin, issuer.token);
      const remove = {
        kind: "remove-copy",
        placementId: placement.placementId,
        sourceWitness: old,
      };
      const removal = yield* preview(otherSocket, remove);
      const unused = yield* preview(otherSocket, remove);

      // The other socket has registered, and the original install and revoked socket both disconnected.
      assert.equal(yield* Queue.take(disconnected), issuer.sessionId);
      assert.equal(yield* Queue.take(disconnected), another.sessionId);
      resumed.socket.terminate();
      assert.equal(yield* Queue.take(disconnected), issuer.sessionId);
      assert.isTrue(publicBinding.isCurrent());
      assert.isUndefined(yield* Ref.get(detached));
      assert.deepInclude(yield* otherSocket.value(list, { opId }), { nextCursor: null });

      const removeInput = {
        reviewId: removal.reviewId,
        requestId: removeRequest,
        operationClass: "filesystem",
      };
      otherSocket.send("abandoned-remove", apply, removeInput);
      yield* Deferred.await(ownerLookup);
      assert.isUndefined(yield* h.journal.findByRequest(issuer.sessionId, removeRequest));
      otherSocket.socket.terminate();
      assert.equal(yield* Queue.take(lastClosed), issuer.sessionId);
      const held = yield* Ref.get(detached);
      assert.isTrue(held?.isCurrent());
      assert.isFalse(publicBinding.isCurrent());
      assert.equal((yield* Effect.flip(readBinding(old))).reason, "snapshot-expired");

      const reconnected = yield* openPlacementSocket(origin, issuer.token);
      const fresh = yield* witness(reconnected);
      assert.notEqual(fresh.snapshotId, old.snapshotId);
      const freshBinding = yield* readBinding(fresh);
      yield* Deferred.succeed(resumeRemove, undefined);
      const removes = yield* reconnected.value(apply, removeInput);
      assert.deepInclude(removes, { receipt: "existing", status: "applied" });
      assert.equal(reservations.get(removeRequest), 1);
      assert.isFalse(held?.isCurrent());
      assert.isTrue(freshBinding.isCurrent());
      const expiredReview = yield* reconnected.call(apply, {
        reviewId: unused.reviewId,
        requestId: "reconnect-old-review",
        operationClass: "filesystem",
      });
      assert.deepEqual(expiredReview.cause, [
        { _tag: "Fail", error: { _tag: "SkillOperationError", reason: "review-invalid" } },
      ]);

      // Pause after the original credential was proved and before the writer starts admission.
      const newInstall = yield* preview(reconnected, installAction);
      const freshApply = yield* Effect.forkScoped(
        reconnected.call(apply, {
          reviewId: newInstall.reviewId,
          requestId: freshRequest,
          operationClass: "filesystem",
        }),
      );
      yield* Deferred.await(beforeFreshReserve);
      assert.isTrue(yield* sessions.revoke(issuer.sessionId));
      yield* Deferred.succeed(resumeFreshReserve, undefined);
      const refusedFresh = yield* Fiber.join(freshApply);
      assert.deepEqual(refusedFresh.cause, [
        { _tag: "Fail", error: { _tag: "SkillOperationError", reason: "stale-grant" } },
      ]);
      assert.isUndefined(yield* h.journal.findByRequest(issuer.sessionId, freshRequest));
      assert.isUndefined(reservations.get(freshRequest));
      yield* Deferred.succeed(resumeFreshInvalidation, undefined);
      assert.equal(yield* Queue.take(lastClosed), issuer.sessionId);

      const linkSession = yield* issue();
      const linkSocket = yield* openPlacementSocket(origin, linkSession.token);
      const linkPreview = yield* preview(linkSocket, {
        kind: "install-link",
        source,
        destination,
        leaf: "SocketLink",
      });
      assert.deepEqual(linkPreview.action, { kind: "install-link" });
      const linkRequest = Ops.SkillOperationRequestId.make("socket-link-install");
      const linkReceipt = yield* linkSocket.value(apply, {
        reviewId: linkPreview.reviewId,
        requestId: linkRequest,
        operationClass: "filesystem",
      });
      assert.deepInclude(linkReceipt, { receipt: "reserved", status: "applied" });
      const linkPath = h.path.join(h.repository, ".agents", "skills", "SocketLink");
      const literal = yield* h.fs.readLink(linkPath);
      yield* Effect.addFinalizer(() => h.fs.chmod(literal, 0o700).pipe(Effect.orDie));
      assert.strictEqual(yield* h.fs.readFileString(h.path.join(linkPath, "SKILL.md")), markdown);
      const installedLink = yield* h.journal.findByRequest(linkSession.sessionId, linkRequest);
      assert.isDefined(installedLink);
      assert.deepNestedInclude(yield* linkSocket.value(list, { opId: installedLink?.opId }), {
        "operations[0].action.kind": "install-link",
      });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live.each(["disconnect", "revoke", "reconnect"] as const)(
  "releases Library indexes and skill inventory on last-socket %s",
  (end) =>
    Effect.gen(function* () {
      const sessionId = AuthSessionId.make("library-socket-test");
      const events: string[] = [];
      const firstDisconnected = yield* Deferred.make<void>();
      const secondDisconnected = yield* Deferred.make<void>();
      const finishFirstNotification = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const invalidated = yield* Deferred.make<void>();
      let disconnected = 0;
      let reviewReleases = 0;
      const services = Layer.mergeAll(
        layerSocketFixture,
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId,
              subject: "library-socket-test",
              method: "bearer-access-token",
              scopes: [AuthFilesystemReadScope],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "library-socket-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () =>
            Effect.suspend(() => {
              events.push("socket-ended");
              if (++disconnected !== 1)
                return Deferred.succeed(secondDisconnected, undefined).pipe(Effect.asVoid);
              return Deferred.succeed(firstDisconnected, undefined).pipe(
                Effect.andThen(
                  end === "reconnect" ? Deferred.await(finishFirstNotification) : Effect.void,
                ),
              );
            }),
          awaitInvalidation: () => Deferred.await(invalidated),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(SkillOperationReviews.SkillOperationReviews)({
          hold: () => undefined,
          release: (owner) =>
            Effect.sync(() => {
              assert.equal(owner, sessionId);
              reviewReleases++;
              return undefined;
            }),
        }),
        Layer.mock(SkillInventory.SkillInventory)({
          releaseSession: (owner: AuthSessionId) =>
            Effect.sync(() => {
              assert.equal(owner, sessionId);
              events.push("inventory-released");
            }),
        }),
        Layer.mock(LibraryManagement.LibraryManagement)({
          listSkillSummaries: ({ limit }, owner) => {
            assert.equal(owner, sessionId);
            if (limit !== 2)
              return Effect.succeed({ status: "indexing", items: [], nextCursor: "fixtureCursor" });
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  events.push("rpc-ended");
                }),
              ),
            );
          },
          releaseSkillSummaryIndexes: (owner) =>
            Effect.sync(() => {
              assert.equal(owner, sessionId);
              events.push("released");
            }).pipe(Effect.andThen(Deferred.succeed(released, undefined)), Effect.asVoid),
        }),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const openSocket = Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<WebSocket>((resolve, reject) => {
              const socket = new WebSocket(
                `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
              );
              socket.once("error", reject);
              socket.once("open", () => resolve(socket));
            }),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      const frame = (id: string, limit: number) =>
        encodeSocketFrame({
          _tag: "Request",
          id,
          tag: WS_METHODS.libraryListSkillSummaries,
          payload: { limit },
          headers: [],
        });
      const list = (socket: WebSocket, id: string) =>
        Effect.promise(
          () =>
            new Promise<unknown>((resolve, reject) => {
              socket.once("error", reject);
              socket.once("message", (data) => resolve(decodeSocketFrame(data.toString())));
              socket.send(frame(id, 1));
            }),
        );

      yield* Effect.addFinalizer(() => Deferred.succeed(finishFirstNotification, undefined));
      const first = yield* openSocket;
      assert.equal(decodeSocketExit(yield* list(first, "first")).exit._tag, "Success");
      assert.deepEqual(events, []);
      if (end === "reconnect") {
        first.terminate();
        yield* Deferred.await(firstDisconnected);

        const reconnect = yield* openSocket;
        assert.equal(decodeSocketExit(yield* list(reconnect, "reconnected")).exit._tag, "Success");
        assert.equal(reviewReleases, 1);
        assert.deepEqual(events, ["inventory-released", "released", "socket-ended"]);

        yield* Deferred.succeed(finishFirstNotification, undefined);
        reconnect.terminate();
        yield* Deferred.await(secondDisconnected);
        assert.equal(reviewReleases, 2);
        return;
      }

      const second = yield* openSocket;
      assert.equal(decodeSocketExit(yield* list(second, "second")).exit._tag, "Success");
      assert.deepEqual(events, []);

      first.terminate();
      yield* Deferred.await(firstDisconnected);
      assert.equal(decodeSocketExit(yield* list(second, "still-open")).exit._tag, "Success");
      assert.deepEqual(events, ["socket-ended"]);
      assert.equal(reviewReleases, 0);

      second.send(frame("in-flight", 2));
      yield* Deferred.await(started);
      if (end === "revoke") yield* Deferred.succeed(invalidated, undefined);
      else second.terminate();
      yield* Deferred.await(released);
      assert.equal(reviewReleases, 1);
      assert.deepEqual(
        events.filter((event) => event !== "socket-ended"),
        ["rpc-ended", "inventory-released", "released"],
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["expiry", "unlink", "standalone session revoke", "link detach"] as const)(
  "closes an idle team RPC socket on %s and denies other audiences",
  (end) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe("2026-01-01T00:00:00Z").epochMilliseconds);
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
          Layer.provideMerge(layerTeamHostAuthFixture),
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId: EnvironmentId.make("team-host-socket"),
                label: "Socket test host",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.0-test",
                capabilities: {
                  repositoryIdentity: true,
                  threadInstructionsRead: true,
                  threadContextFilesList: true,
                  threadToolsReadVersion: 1,
                },
              }),
            }),
          ),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getTurnItem: ({ threadId, itemId }) =>
                DateTime.now.pipe(
                  Effect.map((updatedAt) => ({
                    item: {
                      id: itemId,
                      threadId,
                      runId: null,
                      nodeId: null,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 1,
                      status: "completed",
                      title: null,
                      updatedAt,
                      startedAt: null,
                      completedAt: null,
                      type: "dynamic_tool",
                      input: {},
                      toolName: "t3_attachment_prepare_upload",
                      output: { result: { uploadUrl: `${TEAM_HOST_ORIGIN}${FIXTURE_UPLOAD_URL}` } },
                    },
                  })),
                ),
            }),
          ),
          Layer.provide(layerSocketFixture),
          Layer.provideMerge(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const teamAccess = Context.get(context, TeamHostAccess.TeamHostAccess);
      const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
      const sessions = Context.get(context, SessionStore.SessionStore);
      const identity = Context.get(context, ServerEnvironment.ServerEnvironmentIdentity);
      const relay = yield* makeTeamRelay(yield* identity.getEnvironmentId);
      const adminScopes = new Set(AuthStandardClientScopes);
      yield* teamAccess.enroll(
        {
          challenge: Redacted.make(yield* relay.challenge()),
          relayIssuer: TEAM_RELAY_ISSUER,
          relaySigningPublicKey: relay.relaySigningPublicKey,
          origins: [TEAM_HOST_ORIGIN],
          ...(end === "expiry" ? { profile: "trusted-operator" } : {}),
        },
        adminScopes,
      );
      if (end === "link detach") {
        yield* teamAccess.approveLink(
          {
            challenge: Redacted.make(yield* relay.linkChallenge()),
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
            teamName: TEAM_LINK_TEAM_NAME,
            profile: "viewer",
          },
          adminScopes,
        );
      }
      const key = makeDpopKey();
      const signed = (method: "GET" | "POST", url: string, token?: string) =>
        DateTime.now.pipe(
          Effect.map((now) =>
            key.sign({
              method,
              url,
              ...(token === undefined ? {} : { token }),
              iat: Math.floor(now.epochMilliseconds / 1_000),
            }),
          ),
        );
      const tokenUrl = `${TEAM_HOST_ORIGIN}/oauth/token`;
      const exchangeRequest = signed("POST", tokenUrl).pipe(
        Effect.map((dpop) =>
          HttpServerRequest.fromWeb(
            new Request(tokenUrl, {
              method: "POST",
              headers: { host: "team-host.test", dpop },
            }),
          ),
        ),
      );
      const authToken = yield* teamAccess.exchangeAssertion({
        assertion:
          end === "link detach"
            ? yield* relay.scopedAssertion("socket-link-grant", key.thumbprint)
            : yield* relay.assertion(
                "socket-grant",
                key.thumbprint,
                end === "expiry"
                  ? {
                      profile: "trusted-operator",
                      permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
                    }
                  : {},
              ),
        request: yield* exchangeRequest,
        client: { deviceType: "desktop" },
      });
      const ticketUrl = `${TEAM_HOST_ORIGIN}/api/auth/websocket-ticket/rpc`;
      const ticketRequest = HttpServerRequest.fromWeb(
        new Request(ticketUrl, {
          method: "POST",
          headers: {
            host: "team-host.test",
            authorization: `DPoP ${authToken.access_token}`,
            dpop: yield* signed("POST", ticketUrl, authToken.access_token),
          },
        }),
      );
      const session = yield* auth.authenticateHttpRequest(ticketRequest);
      const ticket = yield* auth.issueWebSocketTicket(session, { use: "rpc" });
      assert.equal(ticket.expiresAt.epochMilliseconds, authToken.expires_at?.epochMilliseconds);
      const legacyTicket = yield* sessions.issueWebSocketToken(session.sessionId);
      assert.isFalse(
        yield* sessions.verifyWebSocketToken(legacyTicket.token).pipe(Effect.isSuccess),
      );
      const wsUrl = new URL("/ws", TEAM_HOST_ORIGIN);
      wsUrl.searchParams.set(
        ORCHESTRATION_PROTOCOL_QUERY_PARAM,
        String(ORCHESTRATION_PROTOCOL_VERSION),
      );
      wsUrl.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
      wsUrl.searchParams.set(
        "dpop",
        yield* signed("GET", `${TEAM_HOST_ORIGIN}/ws`, Redacted.value(ticket.ticket)),
      );
      const mediaRequest = HttpServerRequest.fromWeb(
        new Request(wsUrl, { headers: { host: "team-host.test" } }),
      );
      assert.isFalse(
        yield* auth.authenticateWebSocketUpgrade(mediaRequest, "media").pipe(Effect.isSuccess),
      );
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(`${origin}${wsUrl.pathname}${wsUrl.search}`, {
              headers: { host: "team-host.test", "x-forwarded-proto": "https" },
            }),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      const rpc = (id: string, tag: string, payload: unknown = {}) =>
        Effect.promise(
          () =>
            new Promise<unknown>((resolve, reject) => {
              socket.once("message", (data) => resolve(decodeSocketFrame(data.toString())));
              socket.send(
                encodeSocketFrame({ _tag: "Request", id, tag, payload, headers: [] }),
                (error) => {
                  if (error) reject(error);
                },
              );
            }),
        );
      assert.equal(
        decodeSocketExit(yield* rpc("probe", WS_METHODS.serverProbe)).exit._tag,
        "Success",
      );
      const config = decodeSocketExit(yield* rpc("config", WS_METHODS.serverGetConfig)).exit;
      assert.nestedPropertyVal(config, "value.environment.capabilities.teamHostAccess", 1);
      assert.nestedPropertyVal(config, "value.environment.capabilities.teamHostLinkApproval", 1);
      assert.nestedPropertyVal(config, "value.environment.capabilities.teamHostForegroundStop", 1);
      assert.nestedPropertyVal(config, "value.environment.capabilities.threadToolsReadVersion", 1);
      assert.notNestedProperty(config, "value.environment.capabilities.threadInstructionsRead");
      assert.notNestedProperty(config, "value.environment.capabilities.threadContextFilesList");
      assert.notNestedProperty(config, "value.directEndpoints");
      assert.notNestedProperty(config, "value.settings.providerInstances.codex.env");
      assert.equal(
        decodeSocketExit(yield* rpc("preview", WS_METHODS.previewList)).exit._tag,
        "Failure",
      );
      const tool = decodeSocketExit(
        yield* rpc("work-item", ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
          threadId: "shared-thread",
          itemId: "upload-tool-item",
        }),
      ).exit;
      assert.equal(tool._tag, "Success");
      assert.isFalse(encodeSocketFrame(tool.value).includes(FIXTURE_UPLOAD_URL));
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      const personal = yield* sessions.issue({
        method: "dpop-access-token",
        proofKeyThumbprint: key.thumbprint,
        subject: session.subject,
      });
      switch (end) {
        case "expiry": {
          yield* TestClock.adjust("4 minutes");
          const downgrade = yield* teamAccess.exchangeAssertion({
            assertion: yield* relay.assertion("downgraded-socket-grant", key.thumbprint),
            request: yield* exchangeRequest,
            client: { deviceType: "desktop" },
          });
          assert.equal(downgrade.scope, "orchestration:read");
          yield* TestClock.adjust("1 minute");
          break;
        }
        case "unlink":
          yield* teamAccess.unenroll(TEAM_ENROLLMENT_ID, adminScopes);
          break;
        case "standalone session revoke": {
          const sql = Context.get(context, SqlClient.SqlClient);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`UPDATE auth_sessions SET revoked_at = ${now} WHERE session_id = ${session.sessionId}`;
          yield* TestClock.adjust("5 seconds");
          break;
        }
        case "link detach":
          yield* teamAccess.detachLink(
            { enrollmentId: TEAM_ENROLLMENT_ID, teamId: TEAM_LINK_TEAM_ID },
            adminScopes,
          );
          break;
      }
      yield* Effect.promise(() => closed);
      assert.equal((yield* sessions.verify(personal.token)).sessionId, personal.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(TestClock.layer(), NodeCrypto.layer))),
);

it.effect.each([
  "pending",
  "cached",
  "direct-pending",
  "direct-cached",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const endpoints = [
        ...bound,
        { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
      ];
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishDiscovery)),
              Effect.as([]),
            ),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () =>
            Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "cached" || direct
                  ? Effect.void
                  : Deferred.await(finishRemoteDiscovery),
              ),
              Effect.as(targets),
            ),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed(discovery === "direct-cached" ? endpoints : bound),
          resolve: () =>
            direct
              ? Deferred.succeed(directStarted, undefined).pipe(
                  Effect.andThen(
                    discovery === "direct-cached" ? Effect.void : Deferred.await(finishDirect),
                  ),
                  Effect.andThen(
                    discovery === "direct-failed"
                      ? Effect.die("probe failed")
                      : Effect.succeed(endpoints),
                  ),
                  Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                )
              : Effect.succeed(bound),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("config-test"),
            label: "Config test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "config-test-session",
            }),
        }),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-test"),
              subject: "config-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      yield* Deferred.succeed(finishDiscovery, undefined);
      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.deepEqual(
        snapshot.config.remoteOpenTargets,
        discovery === "cached" || direct ? targets : [],
      );
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-cached" ? endpoints : bound,
      );
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, initialKeybindings);
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      for (let i = 0; i < 4; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("current"),
            subject: "current",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.provide(
            Layer.mergeAll(
              layerUnusedConfigRpcServices,
              Layer.mock(ExternalLauncher.ExternalLauncher)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(UsageLimitSources.UsageLimitSources)({}),
              Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
              Layer.mock(DirectEndpoints.DirectEndpoints)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/unused",
              }),
              Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              Layer.mock(PairingGrantStore.PairingGrantStore)({
                streamChanges: subscribe(pairingChanges),
              }),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "auth-access-test",
                legacyCookieName: undefined,
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    };
    let scansCwd = true;
    let inventoryRead = false;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
        readCapabilityInventory: (input) =>
          Effect.sync(() => {
            assert.deepEqual(input, { instanceId, cwd: "/b" });
            inventoryRead = true;
            return {
              mcp: {
                coverage: "complete" as const,
                authority: "codex-config" as const,
                checkedAt: "2026-10-25T00:00:00.000Z",
                entries: [],
              },
              plugins: {
                coverage: "unknown" as const,
                authority: "none" as const,
                checkedAt: null,
                entries: [],
              },
            };
          }),
      }),
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        getShell: (id) => {
          assert.equal(id, "inventory-project");
          return Effect.succeedSome({ workspaceRoot: "/b" } as never);
        },
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.sync(() => [
          (scansCwd
            ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
            : { instanceId }) as never,
        ]),
        getInstance: () =>
          Effect.sync(
            () =>
              (scansCwd
                ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
                : { instanceId }) as never,
          ),
      }),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
      }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
        resolveTargets: () => Effect.succeed([]),
      }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(
        WsSubscribeServerConfigRpc,
        WsServerRefreshProvidersRpc,
        WsServerReadProviderInventoryRpc,
      ),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "config-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.equal(snapshot.config.librarySkillSummaries, 1);
    assert.isUndefined(snapshot.config.libraryCheckoutThreadInspect);
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("inventory"),
      tag: WS_METHODS.serverReadProviderInventory,
      payload: { instanceId, projectId: ProjectId.make("inventory-project"), cwd: "/unregistered" },
      headers: Headers.empty,
    });
    const inventoryReply = yield* Queue.take(responses);
    assert.equal(inventoryRead, true);
    assert.deepEqual(inventoryReply, {
      cwd: "/b",
      inventory: {
        mcp: {
          coverage: "complete",
          authority: "codex-config",
          checkedAt: "2026-10-25T00:00:00.000Z",
          entries: [],
        },
        plugins: { coverage: "unknown", authority: "none", checkedAt: null, entries: [] },
      },
    });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
        skillsPending: true,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: Array.from({ length: 250 }, (_, index) => ({
        name: `command-${index}`,
        description: "d".repeat(400),
      })),
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a missing thread worktree gets its project's skills in the cwd snapshot", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfigModule.ServerConfig;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project:skills");
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-missing-worktree-project-",
    });
    const skillPath = path.join(workspaceRoot, ".claude", "skills", "finalize", "SKILL.md");
    yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: finalize\n---\n");
    // Removed with `git worktree remove`; only the next turn start recreates it.
    const worktreePath = path.join(serverConfig.worktreesDir, "proj", "t3-6f94fb95");
    const thread = {
      id: ThreadId.make("thread:worktree"),
      projectId,
      archivedAt: null,
      worktreePath,
      branch: "t3/reply-ok",
    } as unknown as OrchestrationV2ThreadShell;
    // WS: outside T3's worktree location and without T3's marker, turn start never recreates it.
    const foreignWorktreePath = path.join(`${workspaceRoot}-worktrees`, "feature");
    const foreignThread = {
      ...thread,
      id: ThreadId.make("thread:foreign-worktree"),
      worktreePath: foreignWorktreePath,
      branch: "feature",
    } as OrchestrationV2ThreadShell;
    const project = {
      id: projectId,
      title: "proj",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    } satisfies OrchestrationProjectShell;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    // Like Claude's probe: project skills come from the scanned cwd, and a missing cwd is final.
    const scan = (cwd: string) =>
      fileSystem.exists(path.join(cwd, ".claude", "skills", "finalize", "SKILL.md")).pipe(
        Effect.orDie,
        Effect.map((found) => ({
          cwd,
          checkedAt: "2026-11-07T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: false,
          skills: found
            ? [{ name: "finalize", path: path.join(cwd, ".claude/skills/finalize"), enabled: true }]
            : [],
        })),
      );
    const responses = yield* Queue.unbounded<unknown>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshWorkspaceSnapshot: (input) =>
          Effect.map(scan(input.scanCwd ?? input.cwd), (snapshot) => [
            { ...provider, workspaceSnapshots: [{ ...snapshot, cwd: input.cwd }] },
          ]),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([]),
        getInstance: () => Effect.succeed({ instanceId, snapshotForCwd: scan } as never),
      }),
      Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: [thread, foreignThread].filter(
                      (candidate) =>
                        options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath,
                    ),
                    archivedThreads: [],
                  } as never),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome(project as never),
            }),
            Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
            Layer.mock(WorkspacePaths.WorkspacePaths)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({}),
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({}),
            Layer.mock(SkillOperationJournal.SkillOperationJournal)({}),
            Layer.mock(SkillPlacementStore.SkillPlacementStore)({}),
          ),
        ),
      ),
      Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : response._tag === "Exit"
              ? Queue.offer(responses, response.exit)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-skills-test"),
            subject: "worktree-skills-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services)),
      ),
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: worktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    const snapshot = refreshed.providers[0]?.workspaceSnapshots?.find(
      (candidate) => candidate.cwd === worktreePath,
    );
    assert.deepEqual(
      snapshot?.skills?.map((skill) => skill.name),
      ["finalize"],
      "the thread's removed worktree should list the project's skills",
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-foreign"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: foreignWorktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const foreign = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      foreign.providers[0]?.workspaceSnapshots
        ?.find((candidate) => candidate.cwd === foreignWorktreePath)
        ?.skills?.map((skill) => skill.name),
      [],
      "a removed worktree T3 did not create should not borrow the project's skills",
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        runStackedAction: () => Effect.fail(failure),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Deferred.succeed(refreshed, cwd).pipe(Effect.andThen(Effect.fail(refreshFailure))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("git-test"),
            subject: "git-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("git"),
      tag: WS_METHODS.gitRunStackedAction,
      payload: { actionId: "action", cwd: "/repo", action: "commit_push" },
      headers: Headers.empty,
    });
    const exit = yield* Queue.take(exits);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a publish whose push fails still refreshes the new remote", () =>
  Effect.gen(function* () {
    const refreshes = yield* Queue.unbounded<string>();
    const exits = yield* Queue.unbounded<string>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        publishRepository: (input) =>
          Effect.fail(
            new SourceControlRepositoryError({
              provider: input.provider,
              operation: "publishRepository",
              detail: 'Created owner/repo and added it as remote "origin", but the push failed.',
            }),
          ),
      }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: (cwd, options) =>
          Queue.offer(refreshes, `identity ${cwd} refresh=${options?.refresh === true}`).pipe(
            Effect.as(null),
          ),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Queue.offer(refreshes, `status ${cwd}`).pipe(Effect.andThen(Effect.die("unused"))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("publish-test"),
            subject: "publish-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("publish"),
      tag: WS_METHODS.sourceControlPublishRepository,
      payload: {
        cwd: "/repo",
        provider: "github",
        repository: "owner/repo",
        visibility: "private",
      },
      headers: Headers.empty,
    });
    assert.equal(yield* Queue.take(exits), "Failure");
    assert.deepEqual(
      [yield* Queue.take(refreshes), yield* Queue.take(refreshes)],
      ["identity /repo refresh=true", "status /repo"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const textDeltaRecords = ({
  threadId,
  messageId,
  itemId,
  startedAt,
}: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly itemId: TurnItemId;
  readonly startedAt: DateTime.Utc;
}) => ({
  makeMessage: (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    role: "assistant" as const,
    text,
    attachments: [],
    streaming,
    createdBy: "agent" as const,
    creationSource: "provider" as const,
    createdAt: startedAt,
    updatedAt,
  }),
  makeReplyItem: (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
    id: itemId,
    type: "assistant_message" as const,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: streaming ? ("running" as const) : ("completed" as const),
    title: null,
    startedAt,
    completedAt: streaming ? null : updatedAt,
    updatedAt,
    messageId,
    text,
    streaming,
  }),
  makeToolItem: (id: string, ordinal: number, at = startedAt) => ({
    id: TurnItemId.make(id),
    type: "command_execution" as const,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: "Check",
    input: "pwd",
    exitCode: 0,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  }),
});

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const stored = (
      sequence: number,
      event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        ...event,
      } as OrchestrationV2DomainEvent,
    });
    const { makeMessage, makeReplyItem, makeToolItem } = textDeltaRecords({
      threadId,
      messageId,
      itemId,
      startedAt: now,
    });
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      stored(1, {
        type: "message.updated",
        occurredAt: now,
        payload: makeMessage("Hel", true, now),
      }),
      stored(2, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeReplyItem("Hel", true, now),
      }),
      // Non-coalescible completed tool flushes each streaming pair immediately without timers.
      stored(3, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeToolItem("item:tool-1", 2),
      }),
      stored(4, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello", true, later),
      }),
      stored(5, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello", true, later),
      }),
      stored(6, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeToolItem("item:tool-2", 3),
      }),
      stored(7, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello!", false, later),
      }),
      stored(8, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello!", false, later),
      }),
    ];
    const collect = (acceptTextDeltas: boolean, events = liveEvents, teamHost = false) =>
      subscribeOrchestrationV2Thread(
        {
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
        },
        teamHost,
      ).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(events),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      );

    const legacyItems = yield* collect(false);
    const deltaItems = yield* collect(true);

    assert.deepEqual(
      legacyItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      liveEvents.map((event) => ["event" as const, event.sequence]),
    );
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[3], {
      kind: "text-delta",
      sequence: 5,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
    });
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });

    // A guest link split across two updates: neither frame holds a whole URL to redact.
    const texts = ["See https://host/guest#", "See https://host/guest#s3cret-token now"];
    const teamItems = yield* collect(
      true,
      texts.flatMap((text, index) => [
        stored(index * 2 + 1, {
          type: "turn-item.updated",
          occurredAt: now,
          payload: makeReplyItem(text, true, now),
        }),
        stored(index * 2 + 2, {
          type: "turn-item.updated",
          occurredAt: now,
          payload: makeToolItem(`item:team-tool-${index}`, index + 2),
        }),
      ]),
      true,
    );
    assert.deepEqual(
      teamItems.flatMap((item) => (item.kind === "text-delta" ? [item.chunk] : [])),
      ["redacted now"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const t0 = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const t2 = DateTime.makeUnsafe("2026-10-13T00:00:02.000Z");
      const t3 = DateTime.makeUnsafe("2026-10-13T00:00:03.000Z");
      const t4 = DateTime.makeUnsafe("2026-10-13T00:00:04.000Z");
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      const { makeMessage, makeReplyItem, makeToolItem } = textDeltaRecords({
        threadId,
        messageId,
        itemId,
        startedAt: t0,
      });

      let streamVersion = 0;
      const persistEvent = (
        event:
          | {
              readonly type: "message.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeMessage>;
            }
          | {
              readonly type: "turn-item.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReplyItem> | ReturnType<typeof makeToolItem>;
            },
      ) =>
        Effect.gen(function* () {
          const version = streamVersion++;
          const eventId = EventId.make(`resume-delta:${version}`);
          const [row] = yield* sql<{ sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${eventId}, 'thread', ${threadId}, ${version}, ${event.type},
              ${DateTime.formatIso(event.occurredAt)}, 'server',
              ${JSON.stringify(event.payload)}, '{}', 2
            ) RETURNING sequence
          `;
          return row!.sequence;
        });

      // Pre-drop turn: seq 1-3 already persisted, seq 4-5 arrive live as a fused text-delta before drop.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t0,
        payload: makeMessage("Hel", true, t0),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeReplyItem("Hel", true, t0),
      });
      const initialHighWater = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeToolItem("item:resume-tool-1", 2, t0),
      });
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:3"),
            threadId,
            type: "message.updated",
            occurredAt: t1,
            payload: makeMessage("Hello", true, t1),
          },
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:4"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t1,
            payload: makeReplyItem("Hello", true, t1),
          },
        },
      ];

      const makeLiveTailService = (
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence?: (afterSequence: number | undefined) => void,
      ) =>
        ({
          ensureLegacyTranscript: () => Effect.void,
          getThreadRecords: () => Effect.fail("no projection"),
          streamStoredEventsFrom: (
            input: Parameters<
              ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
            >[0],
          ) => {
            onAfterSequence?.(input?.afterSequence);
            const afterSequence = input?.afterSequence ?? 0;
            return Stream.fromIterable(events.filter((event) => event.sequence > afterSequence));
          },
        }) as unknown as ThreadManagement.ThreadManagementService["Service"];

      let preDropTailAfterSequence: number | undefined;
      const preDropItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(preDropLive, (afterSequence) => {
            preDropTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(preDropTailAfterSequence, initialHighWater);

      // Persist the two pre-drop live events plus missed mid-turn events recorded while disconnected.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t1,
        payload: makeMessage("Hello", true, t1),
      });
      const dropSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t1,
        payload: makeReplyItem("Hello", true, t1),
      });
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeReplyItem("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeToolItem("item:resume-tool-2", 3, t2),
      });
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t3,
        payload: makeMessage("Hello, world", true, t3),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeReplyItem("Hello, world", true, t3),
      });
      const replayEndSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeToolItem("item:resume-tool-3", 4, t3),
      });

      // Live tail events arriving after resume completes the turn.
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-msg"),
            threadId,
            type: "message.updated",
            occurredAt: t4,
            payload: makeMessage("Hello, world!", false, t4),
          },
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-item"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t4,
            payload: makeReplyItem("Hello, world!", false, t4),
          },
        },
      ];

      let resumedTailAfterSequence: number | undefined;
      const resumedItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: dropSequence,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(liveTail, (afterSequence) => {
            resumedTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(resumedTailAfterSequence, replayEndSequence);

      // Unbroken legacy non-delta stream over the exact same sequence of events.
      let legacyTailAfterSequence: number | undefined;
      const legacyItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(liveTail, (afterSequence) => {
            legacyTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(legacyTailAfterSequence, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const initialProjection: OrchestrationV2ThreadProjection = {
        thread: {
          id: threadId,
          projectId,
          title: "Resume delta test",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: t0,
          updatedAt: t0,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        messages: [],
        turnItems: [],
        visibleTurnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        plans: [],
        subagents: [],
        runtimeRequests: [],
        contextHandoffs: [],
        contextTransfers: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        updatedAt: t0,
      };
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: initialProjection,
      });

      const afterDrop = wireRoundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const preDropSyncIndex = preDropItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(preDropSyncIndex, 0);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(
        preDropItems
          .slice(preDropSyncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.sequence === dropSequence),
      );

      const afterResume = wireRoundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = wireRoundTrip(legacyItems).reduce(applyThreadStreamItem, seed);

      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      const syncIndex = resumedItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(syncIndex, 0);
      assert.isTrue(resumedItems.slice(0, syncIndex).some((item) => item.kind === "text-delta"));
      assert.isTrue(
        resumedItems
          .slice(syncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.target === "message" && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);

      // A team viewer catching up: a guest link split across two stored updates.
      for (const [index, text] of [
        "See https://host/guest#",
        "See https://host/guest#s3cret-token now",
      ].entries()) {
        yield* persistEvent({
          type: "turn-item.updated",
          occurredAt: t4,
          payload: makeReplyItem(text, true, t4),
        });
        yield* persistEvent({
          type: "turn-item.updated",
          occurredAt: t4,
          payload: makeToolItem(`item:resume-team-tool-${index}`, index + 5, t4),
        });
      }
      const teamItems = yield* subscribeOrchestrationV2Thread(
        { threadId, afterSequence: replayEndSequence, acceptTextDeltas: true },
        true,
      ).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.provideService(ThreadManagement.ThreadManagementService, makeLiveTailService([])),
      );
      assert.deepEqual(
        Array.from(teamItems).flatMap((item) => (item.kind === "text-delta" ? [item.chunk] : [])),
        ["redacted now"],
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({ afterSequence: first!.sequence });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = {
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        });
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: identity,
              faviconPath: null,
              repositoryIdentityResolved: true,
            }),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpThreadId = (sessionId: string) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
const acpSessionTags = [
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
] as const;
const acpSessionRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof acpSessionTags)[number]
    > => !(acpSessionTags as ReadonlyArray<string>).includes(tag),
  ),
);
const acpStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedAcpThread = Effect.fn(function* (
  sessionId: string,
  state: { readonly imported: boolean; readonly ran: boolean; readonly nativeId?: string },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const threadId = acpThreadId(sessionId);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
  ];
  if (state.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${threadId}:provider`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${threadId}:provider`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: state.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (state.ran) {
    events.push({
      id: EventId.make(`${threadId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: RunId.make(`${threadId}:run`),
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${threadId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect("ACP session RPCs list a thread missing its history and repair it on import", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
    const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
    const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
    const owned = yield* seedAcpThread("existing-t3-thread", {
      imported: false,
      ran: true,
      nativeId: "owned-session",
    });
    const repaired: Array<ThreadId> = [];
    const deleted: Array<string> = [];
    const session = (sessionId: string) => ({
      sessionId,
      cwd: "/workspace/acp",
      additionalDirectories: [],
      title: null,
      updatedAt: null,
      importedThreadId: null,
    });
    const instance = {
      driverKind: acpDriver,
      snapshot: {
        getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true, canDelete: true } }),
      },
      acpSessionManagement: {
        listSessions: () =>
          Effect.succeed({
            sessions: ["new", "pending", "complete", "ran", "owned-session"].map(session),
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }: { readonly sessionId: string }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
      },
    } as unknown as ProviderInstance;
    const dependencies = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.fresh(layerConfigSources),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: acpProjectId,
            title: "ACP",
            workspaceRoot: "/workspace/acp",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed(instance),
      }),
      Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
        withSessionMutation: (effect) => effect,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          projections
            .getThreadShell(threadId)
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
      }),
      // Repairing an existing thread must not launch another one.
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(AgentSessionImporter.AgentSessionImporter)({
        importNativeHistory: ({ threadId }) =>
          Effect.sync(() => repaired.push(threadId)).pipe(Effect.as(1)),
      }),
      Layer.succeed(SqlClient.SqlClient, sql),
    );
    const services = AcpRegistrySessions.layer.pipe(Layer.provideMerge(dependencies));
    const client = yield* RpcTest.makeClient(acpSessionRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("acp-test"),
            subject: "acp-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        ),
      ),
    );

    const listed = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
    });
    assert.deepEqual(
      listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
        sessionId,
        importedThreadId,
        nativeHistoryPending,
      ]),
      [
        ["new", null, undefined],
        ["pending", pending, true],
        ["complete", complete, undefined],
        ["ran", ran, undefined],
        ["owned-session", owned, undefined],
      ],
    );

    const imported = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "pending",
    });
    assert.deepEqual(imported, { threadId: pending, imported: true });
    assert.deepEqual(repaired, [pending]);
    const reopened = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    });
    assert.deepEqual(reopened, { threadId: owned, imported: false });
    assert.deepEqual(repaired, [pending]);
    const deletion = yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(deletion));
    assert.deepEqual(deleted, []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EventSink.layer.pipe(Layer.provideMerge(acpStores)),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const threadTaskActionTags = [
  ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks,
  ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction,
  ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop,
] as const;
const threadTaskActionRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof threadTaskActionTags)[number]
    > => !(threadTaskActionTags as ReadonlyArray<string>).includes(tag),
  ),
);

it.effect(
  "gates public Tasks action and receipt RPC handlers on the server-owned activation capability before thread lookup or replay while keeping private store/issuer independent",
  () =>
    Effect.gen(function* () {
      const database = SqlitePersistence.layerMemory;
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const exact = makeExactWorkAdapter(instanceId);
      const replayLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "ws-task-action-gate" },
        ProviderAdapterRegistry.layerFromAdapters([exact.adapter]),
        { databaseLayer: database, runEffectWorker: false },
      );
      const gate = yield* ServerEnvironment.makeThreadTaskActionsGate(false);

      const serverEnvBaseLayer = Layer.fresh(ServerEnvironment.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-ws-task-gate-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () => Effect.succeedNone,
            }),
            Layer.succeed(ServerEnvironment.ThreadTaskActionsGate, gate),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const serverEnvService = yield* ServerEnvironment.ServerEnvironment.pipe(
        Effect.provide(serverEnvBaseLayer),
      );
      const realEnvId = yield* serverEnvService.getEnvironmentId;
      const defaultDescriptor = yield* serverEnvService.getDescriptor;
      assert.isUndefined(defaultDescriptor.capabilities.threadTaskActionsV1);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const stopStore = yield* ThreadTaskStopStore;
        const authSessions = yield* AuthSessions.AuthSessionRepository;
        const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:ws-gate");
        const requestId = (n: number) =>
          ThreadTaskRequestId.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: "cmd:ws-gate-create" as never,
          threadId,
          projectId: ProjectId.make("project:ws-gate"),
          title: "WS gate thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const send = (text: string, scheduledTaskId?: ScheduledTaskId) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:ws-gate:${text}`),
            threadId,
            messageId: MessageId.make(`msg:ws-gate:${text}`),
            text,
            attachments: [],
            dispatchMode: {
              type:
                text === "active" || text === "native" ? "start_immediately" : "queue_after_active",
            },
            createdBy: "user",
            creationSource: "web",
            ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
          });
        yield* send("active");
        yield* send("editable");
        yield* send("removable");
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("cmd:ws-gate:watch"),
          threadId,
          host: "github.com",
          repository: "example/tasks",
          number: 7,
          watching: true,
          link: { url: "https://github.com/example/tasks/pull/7", source: "agent" },
        });

        // Pre-seed a committed receipt in the private store (e.g. from WP2d/composer) to prove
        // the private store remains reachable while the public WS gate is closed.
        const privateOpId = "00000000-0000-4000-8000-000000009001" as ThreadTaskRequestId;
        yield* stopStore.insertOperation({
          operationId: privateOpId,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: realEnvId,
          principal: "ws-gate-operator",
          audience: "ordinary",
          canonicalRequestDigest: "1".repeat(64),
          targets: [
            {
              ordinal: 0,
              rowKey: "a".repeat(64) as ThreadTaskKey,
              action: "removeQueued",
              expectedGeneration: "2".repeat(64) as ThreadTaskGeneration,
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "removed" },
            },
          ],
        });

        const schedules = Layer.mock(ScheduledTasks.ScheduledTaskService)({
          listForThread: () => Effect.succeed([]),
          watchThreadChanges: () => Stream.empty,
        });
        const tasksGraph = yield* Layer.build(
          layerThreadTasksForRoutes.pipe(
            Layer.provideMerge(layerThreadTaskStopRuntime),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(
                  ProjectionStore.ProjectionStoreV2,
                  yield* ProjectionStore.ProjectionStoreV2,
                ),
                Layer.succeed(EventSink.EventSinkV2, yield* EventSink.EventSinkV2),
                Layer.succeed(EffectOutbox.EffectOutboxV2, yield* EffectOutbox.EffectOutboxV2),
                Layer.succeed(
                  ProviderSessionManager.ProviderSessionManagerV2,
                  yield* ProviderSessionManager.ProviderSessionManagerV2,
                ),
                Layer.succeed(ThreadTaskStopStore, stopStore),
                Layer.succeed(SqlClient.SqlClient, sql),
                Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                Layer.succeed(ServerEnvironment.ThreadTaskActionsGate, gate),
                ManagedPolicy.layerTest().pipe(Layer.orDie),
                schedules,
                NodeCrypto.layer,
              ),
            ),
          ),
        );
        const stopWorker = Context.get(tasksGraph, ThreadTaskStopService.ThreadTaskStopWorker);
        assert.notStrictEqual(stopWorker, yield* ThreadTaskStopService.ThreadTaskStopWorker);
        assert.notStrictEqual(
          Context.get(tasksGraph, ThreadTaskStopService.ThreadTaskStopService),
          yield* ThreadTaskStopService.ThreadTaskStopService,
        );
        const serverEnvLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, serverEnvService);

        const dependencies = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.fresh(layerConfigSources),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
          Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
          Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
          Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
          Layer.succeed(SqlClient.SqlClient, sql),
          serverEnvLayer,
          Layer.succeedContext(tasksGraph),
        );

        const client = yield* RpcTest.makeClient(threadTaskActionRpcs).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("ws-gate-session"),
                subject: "ws-gate-operator",
                method: "browser-session-cookie",
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              },
              {},
              yield* ServerBrowser.ServerBrowser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(
              Layer.provide(dependencies),
              Layer.merge(
                RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
              ),
            ),
          ),
        );

        // Activation OFF: public applyThreadTaskAction returns unsupported BEFORE thread lookup,
        // replay lookup, or readLocal even when ThreadTasksService is wired!
        const missingThreadApply = yield* client[ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction](
          {
            threadId: ThreadId.make("thread:does-not-exist"),
            requestId: privateOpId,
            selection: { kind: "all", actionSetStamp: "0".repeat(64) as ThreadTaskGeneration },
          },
        ).pipe(Effect.flip);
        assert.strictEqual(missingThreadApply._tag, "ThreadTasksError");
        if (missingThreadApply._tag !== "ThreadTasksError")
          return assert.fail("expected ThreadTasksError");
        assert.strictEqual(missingThreadApply.reason, "unsupported");

        const liveThreadApply = yield* client[ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]({
          threadId,
          requestId: "00000000-0000-4000-8000-000000009002" as ThreadTaskRequestId,
          selection: { kind: "all", actionSetStamp: "0".repeat(64) as ThreadTaskGeneration },
        }).pipe(Effect.flip);
        assert.strictEqual(liveThreadApply._tag, "ThreadTasksError");
        if (liveThreadApply._tag !== "ThreadTasksError")
          return assert.fail("expected ThreadTasksError");
        assert.strictEqual(liveThreadApply.reason, "unsupported");
        assert.isTrue(
          Option.isNone(
            yield* stopStore.getOperation(
              "00000000-0000-4000-8000-000000009002" as ThreadTaskRequestId,
            ),
          ),
        );

        // Activation OFF: public getThreadTaskStop returns unavailable BEFORE reading the store!
        const gatedRead = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]({
          threadId,
          page: { kind: "history" },
        }).pipe(Effect.flip);
        assert.strictEqual(gatedRead._tag, "ThreadTasksError");
        if (gatedRead._tag !== "ThreadTasksError") return assert.fail("expected ThreadTasksError");
        assert.strictEqual(gatedRead.reason, "unavailable");

        // Private store remains independently reachable while the public WS gate is OFF.
        assert.isTrue(Option.isSome(yield* stopStore.getOperation(privateOpId)));

        const subscribe = () =>
          client[ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]({ threadId });
        const readCut = (stream: ReturnType<typeof subscribe>) =>
          stream.pipe(
            Stream.takeUntil((frame) => frame.kind === "ready"),
            Stream.runCollect,
          );
        const closedCut = yield* readCut(subscribe());
        assert.isTrue(
          closedCut.every((frame) => frame.kind !== "ready" || frame.stopAll === undefined),
        );
        assert.isFalse(
          closedCut.some(
            (frame) =>
              frame.kind === "rows" && frame.entries.some((entry) => entry.kind === "receipt"),
          ),
        );

        // Reuse the exact selections returned by the server.
        yield* gate.setEnabled(true);
        assert.isTrue((yield* serverEnvService.getDescriptor).capabilities.threadTaskActionsV1);
        const openedCut = yield* readCut(subscribe());
        assert.isTrue(
          openedCut.some(
            (frame) =>
              frame.kind === "rows" &&
              frame.entries.some(
                (entry) => entry.kind === "receipt" && entry.receipt.operationId === privateOpId,
              ),
          ),
        );
        const queueControls = openedCut
          .flatMap((frame) => (frame.kind === "rows" ? frame.entries : []))
          .flatMap((entry) =>
            entry.kind === "row" && entry.row.kind === "queue" ? [entry.row.control] : [],
          );
        assert.lengthOf(queueControls, 2);
        const [editable, removable] = queueControls;
        assert(
          editable?.kind === "row" && editable.locator.kind === "run",
          "expected the streamed editable queue selection",
        );
        assert(removable?.kind === "row", "expected the streamed removable queue selection");
        const initialReady = openedCut.find((frame) => frame.kind === "ready");
        assert(initialReady?.stopAll);
        assert.includeDeepMembers(
          [...initialReady.stopAll.targets],
          [
            { kind: "queue", count: 2 },
            { kind: "watch", count: 1 },
          ],
        );
        const watch = openedCut
          .flatMap((frame) => (frame.kind === "rows" ? frame.entries : []))
          .find((entry) => entry.kind === "row" && entry.row.kind === "watch");
        assert(watch?.kind === "row" && watch.row.control.kind === "row");
        assert.strictEqual(watch.row.control.action, "unwatch");

        const mountedFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
        yield* subscribe().pipe(
          Stream.runForEach((frame) => Queue.offer(mountedFrames, frame)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const readMountedCut = () => readCut(Stream.fromQueue(mountedFrames));
        const nextMountedCut = () =>
          TestClock.adjust("250 millis").pipe(Effect.andThen(readMountedCut));
        assert.deepEqual(
          (yield* readMountedCut()).find((frame) => frame.kind === "ready")?.stopAll,
          initialReady.stopAll,
        );

        const apply = (
          id: number,
          selection:
            | typeof editable
            | {
                readonly kind: "all";
                readonly actionSetStamp: ThreadTaskGeneration;
              },
        ) =>
          client[ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]({
            threadId,
            requestId: requestId(id),
            selection,
          });

        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("cmd:ws-gate:edit"),
          threadId,
          runId: editable.locator.runId,
          text: "edited without changing the message ID",
        });
        const staleRow = yield* apply(9002, editable);
        assert.strictEqual(staleRow.receipt.totals.refused, 1);
        const staleRowPage = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]({
          threadId,
          page: { kind: "targets", operationId: requestId(9002) },
        });
        assert(staleRowPage.kind === "targets");
        assert.deepEqual(staleRowPage.targets[0]?.outcome, {
          state: "refused",
          reason: "stale_generation",
        });
        const editCut = yield* nextMountedCut();
        const edited = editCut
          .flatMap((frame) => (frame.kind === "patch" ? frame.upserts : []))
          .find(
            (entry) =>
              entry.kind === "row" && entry.row.title === "edited without changing the message ID",
          );
        assert(edited?.kind === "row" && edited.row.control.kind === "row");
        assert.notEqual(edited.row.control.expectedGeneration, editable.expectedGeneration);
        assert.strictEqual((yield* apply(9003, removable)).receipt.totals.confirmed, 1);

        const beforeAdd = (yield* nextMountedCut()).find((frame) => frame.kind === "ready");
        assert(beforeAdd?.stopAll);
        assert.notEqual(beforeAdd.stopAll.actionSetStamp, initialReady.stopAll.actionSetStamp);
        yield* send("scheduled", ScheduledTaskId.make("schedule:ws-gate"));
        const staleAll = yield* apply(9004, {
          kind: "all",
          actionSetStamp: beforeAdd.stopAll.actionSetStamp,
        });
        assert.strictEqual(staleAll.receipt.totals.refused, 1);
        const staleOperation = yield* stopStore.getOperation(requestId(9004));
        assert(Option.isSome(staleOperation));
        assert.strictEqual(
          staleOperation.value.operation.operationRefusalReason,
          "stale_action_set",
        );

        const current = (yield* nextMountedCut()).find((frame) => frame.kind === "ready");
        assert(current?.stopAll);
        assert.strictEqual(current.stopAll.queuePolicy, "hold");
        assert.notEqual(current.stopAll.actionSetStamp, beforeAdd.stopAll.actionSetStamp);
        const stopped = yield* apply(9005, {
          kind: "all",
          actionSetStamp: current.stopAll.actionSetStamp,
        });
        assert.strictEqual(stopped.receipt.totals.refused, 0);
        const stoppedProjection = yield* orchestrator.getThreadProjection(threadId);
        const queued = stoppedProjection.runs.filter((run) => run.status === "queued");
        assert.lengthOf(queued, 2);
        assert.isTrue(queued.every((run) => run.queueHeld && run.queueHoldReason === "tasks_stop"));
        assert.isUndefined(stoppedProjection.thread.pullRequests?.[0]?.watch);
        const heldCut = yield* nextMountedCut();
        assert.isUndefined(heldCut.find((frame) => frame.kind === "ready")?.stopAll);
        const held = heldCut
          .flatMap((frame) => (frame.kind === "patch" ? frame.upserts : []))
          .find(
            (entry) =>
              entry.kind === "row" && entry.row.title === "edited without changing the message ID",
          );
        assert(held?.kind === "row" && held.row.control.kind === "row");
        assert.strictEqual(
          held.row.control.expectedGeneration,
          edited.row.control.expectedGeneration,
        );

        yield* gate.setEnabled(false);
        const disabledCut = yield* nextMountedCut();
        assert.isTrue(
          disabledCut.some(
            (frame) =>
              frame.kind === "patch" &&
              frame.upserts.some(
                (entry) =>
                  entry.kind === "row" &&
                  entry.row.kind === "queue" &&
                  entry.row.control.kind === "readOnly",
              ),
          ),
        );
        yield* gate.setEnabled(true);
        const reenabledCut = yield* nextMountedCut();
        assert.isTrue(
          reenabledCut.some(
            (frame) =>
              frame.kind === "patch" &&
              frame.upserts.some(
                (entry) =>
                  entry.kind === "row" &&
                  entry.row.kind === "queue" &&
                  entry.row.control.kind === "row",
              ),
          ),
        );

        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("cmd:ws-gate:resume"),
          threadId,
        });
        assert((yield* nextMountedCut()).find((frame) => frame.kind === "ready")?.stopAll);

        const openedRead = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]({
          threadId,
          page: { kind: "history" },
        });
        assert.strictEqual(openedRead.kind, "history");
        if (openedRead.kind === "history") {
          assert.isAtLeast(openedRead.receipts.length, 2);
        }

        const issuedAt = yield* DateTime.now;
        yield* authSessions.create({
          sessionId: AuthSessionId.make("ws-gate-session"),
          subject: "ws-gate-operator",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          method: "browser-session-cookie",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "unknown",
            os: null,
            browser: null,
          },
          issuedAt,
          expiresAt: DateTime.addDuration(issuedAt, "1 hour"),
        });
        yield* send("native");
        const nativeProjection = yield* orchestrator.getThreadProjection(threadId);
        const nativeRun = nativeProjection.runs.find(
          (run) => run.userMessageId === MessageId.make("msg:ws-gate:native"),
        );
        assert(nativeRun);
        const nativeAttempt = nativeProjection.attempts.find(
          (attempt) => attempt.id === nativeRun.activeAttemptId,
        );
        assert(nativeAttempt);
        const { work } = yield* mountExactTurn(exact, nativeRun, nativeAttempt, "ws-exact");

        yield* gate.setEnabled(false);
        const beforeClosedCapture = exact.controls.captures;
        const exactOff = yield* readCut(subscribe());
        exact.controls.qualified = false;
        const darkOff = yield* readCut(subscribe());
        assert.strictEqual(exact.controls.captures, beforeClosedCapture);
        const comparable = (frames: typeof exactOff) =>
          frames.map((frame) => ({ ...frame, epoch: "stable" }));
        assert.deepEqual(comparable(exactOff), comparable(darkOff));
        exact.controls.qualified = true;
        yield* gate.setEnabled(true);

        const exactControl = (cut: typeof exactOff) =>
          cut
            .flatMap((frame) => (frame.kind === "rows" ? frame.entries : []))
            .find(
              (entry) =>
                entry.kind === "row" &&
                entry.row.control.kind === "row" &&
                entry.row.control.action === "interruptTurn",
            );
        const beforeRotation = yield* readCut(subscribe());
        const oldControl = exactControl(beforeRotation);
        assert(oldControl?.kind === "row" && oldControl.row.control.kind === "row");
        exact.setWork({
          ...work,
          native: { ...work.native, routeIncarnation: "ws-exact-rotated" },
        });
        const rejected = yield* apply(9010, oldControl.row.control);
        assert.strictEqual(rejected.receipt.totals.refused, 1);
        assert.lengthOf(exact.offered, 0);

        const qualified = yield* readCut(subscribe());
        const control = exactControl(qualified);
        assert(control?.kind === "row" && control.row.control.kind === "row");
        const stopAll = qualified.find((frame) => frame.kind === "ready")?.stopAll;
        assert(stopAll?.targets.some((row) => row.kind === "run"));
        const accepted = yield* apply(9011, control.row.control);
        assert.strictEqual(accepted.receipt.totals.accepted, 1);
        const replayed = yield* apply(9011, control.row.control);
        assert.deepEqual(replayed.receipt, accepted.receipt);
        yield* gate.setEnabled(false);
        const localStop = Context.get(tasksGraph, ThreadTaskStopService.ThreadTaskStopService);
        const selection = control.row.control;
        const localApply = (requestId: ThreadTaskRequestId) =>
          localStop.apply({
            owner: { threadId, environmentId: realEnvId },
            authority: {
              sessionId: AuthSessionId.make("ws-gate-session"),
              principal: "ws-gate-operator",
              audience: "ordinary",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            },
            request: { threadId, requestId, selection },
          });
        assert.deepEqual((yield* localApply(requestId(9011))).receipt, accepted.receipt);
        assert.equal((yield* localApply(requestId(9013)).pipe(Effect.flip)).reason, "unsupported");
        assert.isTrue(Option.isNone(yield* stopStore.getOperation(requestId(9013))));
        yield* gate.setEnabled(true);
        const follower = yield* apply(9012, control.row.control);
        assert.strictEqual(follower.receipt.totals.accepted, 1);
        const changes = yield* stopStore.subscribeChanges;
        assert.isTrue(yield* stopWorker.runOnce);
        assert.isFalse(yield* stopWorker.runOnce);
        assert.lengthOf(exact.offered, 1);
        yield* changes.pipe(
          Stream.filter((change) => change.operationId === requestId(9011)),
          Stream.runHead,
        );
        exact.offered[0]!.admission.observe({ kind: "ack" });
        exact.offered[0]!.admission.observe({ kind: "terminal", status: "interrupted" });
        yield* changes.pipe(
          Stream.filter((change) => change.operationId === requestId(9012)),
          Stream.mapEffect(() => stopStore.getOperation(requestId(9012))),
          Stream.filter((receipt) => Option.isSome(receipt) && receipt.value.operation.settled),
          Stream.runHead,
        );
        for (const id of [9011, 9012]) {
          const page = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]({
            threadId,
            page: { kind: "targets", operationId: requestId(id) },
          });
          assert(page.kind === "targets");
          assert.deepEqual(page.targets[0]?.outcome, {
            state: "ended",
            terminalStatus: "interrupted",
          });
        }
      }).pipe(Effect.provide(Layer.mergeAll(database, replayLayer)));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "propagates Team Host profile into config and lifecycle (welcome/ready) descriptors and wires Tasks WS read/relay while keeping write stubs unavailable",
  () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env:team-host-tasks");
      const threadId = ThreadId.make("thread:ws-tasks");
      const epoch = "00000000-0000-4000-8000-000000000042";
      const observedAuthorities: Array<ThreadTasksService.ThreadTasksAuthority> = [];
      const hostDescriptor = {
        environmentId: envId,
        label: "Team Host",
        serverVersion: "0.0.0-test",
        platform: { os: "linux" as const, arch: "x64" as const },
        capabilities: {
          repositoryIdentity: true as const,
          threadTasksV1: true as const,
          peerThreadTasksRelayV1: true as const,
          linkThreadTasksReadV1: true as const,
          // Verify Addendum P3-3 gating when WP2a/WP2d later enable action flags on the host descriptor.
          threadTaskActionsV1: true as const,
          remoteComposerStopReadV1: true as const,
        },
      };
      const lifecycleEvents = [
        {
          version: 1 as const,
          sequence: 1,
          type: "welcome" as const,
          payload: { environment: hostDescriptor, cwd: "/secret/host/path", projectName: "demo" },
        },
        {
          version: 1 as const,
          sequence: 2,
          type: "ready" as const,
          payload: { environment: hostDescriptor, at: "2026-11-24T00:00:00.000Z" },
        },
      ];
      const opened: boolean[] = [];
      const forwarded: Array<boolean | undefined> = [];
      const makeClient = (profile: "viewer" | "trusted-operator" | undefined) => {
        const scopes =
          profile === undefined ? AuthStandardClientScopes : [...TEAM_HOST_PERMISSIONS[profile]];
        const dependencies = Layer.mergeAll(
          layerSocketFixture,
          Layer.mock(SkillOperationExecutor.SkillOperationExecutor)({
            isAdmissionOpen: () => true,
          }),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            getDescriptor: () =>
              Effect.succeed({
                mode: "token" as const,
                bootstrapMethods: [],
                sessionMethods: ["dpop-access-token" as const],
              } as never),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(envId),
            getDescriptor: Effect.succeed(hostDescriptor),
          }),
          Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
            snapshot: Effect.succeed({ sequence: 2, events: lifecycleEvents }),
            stream: Stream.empty,
          }),
          Layer.mock(ThreadTasksService.ThreadTasksService)({
            subscribe: ({ authority }) => {
              observedAuthorities.push(authority);
              return Stream.make(
                {
                  version: 1 as const,
                  epoch,
                  revision: 1,
                  kind: "reset" as const,
                  totalCount: 0,
                  ownerAvailability: "complete" as const,
                },
                {
                  version: 1 as const,
                  epoch,
                  revision: 1,
                  kind: "ready" as const,
                  totalCount: 0,
                  finalChunkIndex: null,
                },
              );
            },
          }),
          Layer.mock(PeerThreadRelay.PeerThreadRelay)({
            subscribe: (input) => {
              forwarded.push(input.acceptTextDeltas);
              return Stream.suspend(() => {
                opened.push(true);
                return Stream.empty;
              });
            },
            subscribeTasks: () =>
              Stream.make(
                {
                  version: 1 as const,
                  epoch,
                  revision: 1,
                  kind: "reset" as const,
                  totalCount: 0,
                  ownerAvailability: "complete" as const,
                },
                {
                  version: 1 as const,
                  epoch,
                  revision: 1,
                  kind: "ready" as const,
                  totalCount: 0,
                  finalChunkIndex: null,
                },
              ),
          }),
        );
        return RpcTest.makeClient(WsRpcGroup).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make(`session:${profile ?? "ordinary"}`),
                subject: profile ?? "ordinary",
                method: "dpop-access-token",
                scopes,
                ...(profile === undefined
                  ? {}
                  : {
                      teamHost: {
                        enrollmentId: TEAM_ENROLLMENT_ID,
                        profile,
                        deadlineNanos: BigInt(Number.MAX_SAFE_INTEGER),
                      },
                    }),
              },
              {},
              ServerBrowser.ServerBrowser.of({} as never),
              () => Effect.void,
              { secretReferences: true },
            ).pipe(
              Layer.provide(dependencies),
              Layer.merge(
                RpcAuthorization.layer(
                  scopes,
                  undefined,
                  profile === undefined ? undefined : { profile, isActive: Effect.succeed(true) },
                ),
              ),
            ),
          ),
        );
      };

      // Viewer: sees threadTasksV1, NEVER threadTaskActionsV1 or remoteComposerStopReadV1 (config + welcome + ready)
      const viewer = yield* makeClient("viewer");
      const viewerConfig = yield* viewer[WS_METHODS.serverGetConfig]({});
      assert.isUndefined(viewerConfig.librarySkillSummaries);
      assert.isUndefined(viewerConfig.libraryCheckoutThreadInspect);
      assert.notProperty(viewerConfig, "skillPlacementOps");
      const viewerInitialConfig = Option.getOrThrow(
        yield* Stream.runHead(viewer[WS_METHODS.subscribeServerConfig]({})),
      );
      if (viewerInitialConfig.type !== "snapshot")
        throw new Error("Missing Team Host config snapshot");
      assert.notProperty(viewerInitialConfig.config, "skillPlacementOps");
      assert.isTrue(viewerConfig.environment.capabilities.threadTasksV1);
      assert.isUndefined(viewerConfig.environment.capabilities.threadTaskActionsV1);
      assert.isUndefined(viewerConfig.environment.capabilities.remoteComposerStopReadV1);
      const viewerLife = yield* viewer[WS_METHODS.subscribeServerLifecycle]({}).pipe(
        Stream.take(2),
        Stream.runCollect,
      );
      for (const ev of viewerLife) {
        if (ev.type === "welcome" || ev.type === "ready") {
          assert.isTrue(ev.payload.environment.capabilities.threadTasksV1);
          assert.isUndefined(ev.payload.environment.capabilities.threadTaskActionsV1);
          assert.isUndefined(ev.payload.environment.capabilities.remoteComposerStopReadV1);
        }
      }
      const viewerTasks = yield* viewer[ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]({
        threadId,
      }).pipe(Stream.runCollect);
      assert.deepEqual(
        viewerTasks.map((f) => f.kind),
        ["reset", "ready"],
      );

      // Trusted-operator: sees threadTasksV1 AND allowlisted action flags when present on host descriptor (config + welcome + ready)
      const operator = yield* makeClient("trusted-operator");
      const operatorConfig = yield* operator[WS_METHODS.serverGetConfig]({});
      assert.isUndefined(operatorConfig.librarySkillSummaries);
      assert.isUndefined(operatorConfig.libraryCheckoutThreadInspect);
      assert.notProperty(operatorConfig, "skillPlacementOps");
      const operatorInitialConfig = Option.getOrThrow(
        yield* Stream.runHead(operator[WS_METHODS.subscribeServerConfig]({})),
      );
      if (operatorInitialConfig.type !== "snapshot")
        throw new Error("Missing Team Host config snapshot");
      assert.notProperty(operatorInitialConfig.config, "skillPlacementOps");
      assert.isTrue(operatorConfig.environment.capabilities.threadTasksV1);
      assert.isTrue(operatorConfig.environment.capabilities.threadTaskActionsV1);
      assert.isTrue(operatorConfig.environment.capabilities.remoteComposerStopReadV1);
      const operatorLife = yield* operator[WS_METHODS.subscribeServerLifecycle]({}).pipe(
        Stream.take(2),
        Stream.runCollect,
      );
      for (const ev of operatorLife) {
        if (ev.type === "welcome" || ev.type === "ready") {
          assert.isTrue(ev.payload.environment.capabilities.threadTasksV1);
          assert.isTrue(ev.payload.environment.capabilities.threadTaskActionsV1);
          assert.isTrue(ev.payload.environment.capabilities.remoteComposerStopReadV1);
        }
      }
      yield* operator[ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]({ threadId }).pipe(
        Stream.runCollect,
      );

      // Ordinary client: direct Tasks subscribe + peer relay subscribe work, write/stop stubs stay unavailable.
      const ordinary = yield* makeClient(undefined);
      yield* ordinary[ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]({ threadId }).pipe(
        Stream.runCollect,
      );
      const watch = (client: typeof ordinary) =>
        client[WS_METHODS.peerLinksSubscribeThread]({
          environmentId: envId,
          threadId,
          acceptTextDeltas: true,
        }).pipe(Stream.runCollect);
      for (const client of [viewer, operator]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(client))));
      }
      assert.deepEqual(opened, []);
      yield* watch(ordinary);
      assert.deepEqual(opened, [true]);
      assert.deepEqual(forwarded, [undefined, undefined, true]);
      const relayed = yield* ordinary[WS_METHODS.peerLinksSubscribeThreadTasks]({
        environmentId: envId,
        threadId,
      }).pipe(Stream.runCollect);
      assert.deepEqual(
        relayed.map((f) => f.kind),
        ["reset", "ready"],
      );
      const stopReadExit = yield* ordinary[ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]({
        threadId,
        page: { kind: "history" },
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(stopReadExit));
      const applyExit = yield* ordinary[ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]({
        threadId,
        requestId: epoch,
        selection: { kind: "all", actionSetStamp: "0".repeat(64) },
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(applyExit));

      assert.deepEqual(
        observedAuthorities.map((a) => a.audience),
        ["viewer", "trusted-operator", "ordinary"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);
