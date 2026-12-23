import { noExactWork } from "./orchestration-v2/testkit/ProviderSessionManagerFixtures.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  CommandId,
  EnvironmentId,
  SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  type ServerLifecycleStreamEvent,
  ThreadTaskRequestId,
} from "@t3tools/contracts";
import {
  SkillOperationRequestId,
  SkillOperationReviewId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import type {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NetService from "@t3tools/shared/Net";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { FetchHttpClient, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { Command, GlobalFlag } from "effect/cli";

import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

import * as ServerConfig from "./config.ts";
import * as SecretStoreAdmission from "./auth/SecretStoreAdmission.ts";
import { acquireLayoutLock } from "./auth/SecretStoreLock.ts";
import { acquireIsolatedHomeFixture } from "./auth/secretStoreIsolation.testkit.ts";
import * as CliServer from "./cli/server.ts";
import { ShutdownIntent } from "./cloud/updateHandoff.ts";
import * as DatabaseMaintenance from "./persistence/DatabaseMaintenance.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as PiDurableHostLifecycle from "./provider/PiDurableHostLifecycle.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Keybindings from "./keybindings.ts";
import { ExactTaskStopSettlement } from "./orchestration-v2/ExactTaskStopSettlement.ts";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { runMigrations } from "./persistence/Migrations.ts";
import * as ActivePrompts from "./provider/ActivePrompts.ts";
import * as SkillInventory from "./provider/SkillInventory.ts";
import { layerLibraryManagement, layerLowerSkills, layerUpperSkills } from "./server.ts";
import * as GitSkillExcludes from "./skills/GitSkillExcludes.ts";
import * as SkillMutationSource from "./skills/SkillMutationSource.ts";
import * as SkillMutationTarget from "./skills/SkillMutationTarget.ts";
import * as SkillMutationWorker from "./skills/SkillMutationWorker.ts";
import * as SkillOperationExecutor from "./skills/SkillOperationExecutor.ts";
import * as SkillOperationJournal from "./skills/SkillOperationJournal.ts";
import * as SkillOperationReviews from "./skills/SkillOperationReviews.ts";
import * as LibraryManagement from "./library/LibraryManagement.ts";
import * as PackageLibrary from "./library/PackageLibrary.ts";
import { SkillPlacementChanges } from "./skills/SkillPlacementChanges.ts";
import * as SkillPlacementStore from "./skills/SkillPlacementStore.ts";
import * as SkillPlacements from "./skills/SkillPlacements.ts";
import * as SkillSetup from "./skills/skillSetup.ts";
import {
  copyInstallStepImages,
  copyPersistedStepImages,
  copySha256Hex,
  type CopyInstallPersistedPlan,
  type CopyRemovePersistedPlan,
  type CopyUpdatePersistedPlan,
} from "./skills/skillCopyRecovery.ts";
import { serializeSkillIdentity } from "./skills/skillCheckoutWitness.ts";
import {
  buildSkillRootClaims,
  skillLeafKey,
  skillLogicalRootKey,
  skillPhysicalRootKey,
} from "./skills/skillOperationClaims.ts";
import * as WorkerMain from "./skills/skillMutationWorkerMain.ts";
import { linkImage } from "./skills/skillTreeObservation.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";

it.effect.each([
  "disabled-codex",
  "disabled-default",
  "launch-failure",
  "project-failure",
  "project-refused",
] as const)("keeps bootstrap launch failures separate from project failures: %s", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("bootstrap-project");
    const instanceId = ProviderInstanceId.make(
      scenario === "disabled-default" ? "custom" : "codex",
    );
    const events: ServerLifecycleStreamEvent[] = [];
    const recovery = {
      terminalizedRuns: 0,
      stoppedSessions: 0,
      closedRequests: 0,
      retiredEffects: 0,
      requeuedEffects: 0,
    };
    const imports = { importedThreadCount: 0, importedMessageCount: 0 };
    const shutdownOrder: Array<string> = [];
    const excludeStopTargets =
      scenario === "disabled-codex"
        ? [
            {
              operationId: ThreadTaskRequestId.make("00000000-0000-4000-8000-000000000001"),
              ordinal: 0,
            },
          ]
        : [];
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Path.layer,
      Layer.mock(ServerConfig.ServerConfig)({
        ...(yield* ServerConfig.deriveServerPaths("/bootstrap-project", undefined).pipe(
          Effect.provide(Path.layer),
        )),
        baseDir: "/bootstrap-project",
        logLevel: "Error",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        staticDir: undefined,
        devAllowedOrigins: [],
        desktopBootstrapToken: undefined,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        mode: "web",
        cwd: "/bootstrap-project",
        host: "localhost",
        port: 3773,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "browser",
        autoBootstrapProjectFromCwd: true,
      }),
      Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        pendingThreadCount: Effect.succeed(0),
        reconcileShells: Effect.succeed(imports),
        importPendingTranscripts: Effect.succeed(imports),
      }),
      Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
        recover: Effect.succeed(recovery),
        prepareForShutdown: Effect.void,
        reconcile: (trigger, options) =>
          Effect.sync(() => {
            if (trigger === "shutdown") {
              shutdownOrder.push("reconcile");
              assert.deepEqual(options?.excludeStopTargets ?? [], excludeStopTargets);
            }
            return recovery;
          }),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({ recoverDelegatedTasks: Effect.void }),
      Layer.succeed(ServerEnvironment.PeerComposerStopGate, {
        enabled: Effect.succeed(true),
        close: () => {
          shutdownOrder.push("close composer admission");
        },
        drain: Effect.sync(() => {
          shutdownOrder.push("drain composer exchanges");
        }),
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        ...noExactWork,
        shutdown: Effect.sync(() => {
          shutdownOrder.push("retire");
        }),
      }),
      Layer.succeed(ExactTaskStopSettlement, {
        close: () => {
          shutdownOrder.push("close");
        },
        drain: Effect.sync(() => {
          shutdownOrder.push("drain");
        }),
        activeKeys: () => excludeStopTargets,
        reserve: () => undefined,
        claimedJob: () => undefined,
        providerClaimsBlocked: () => true,
        start: Effect.void,
      }),
      Layer.mock(PiDurableHostLifecycle.PiDurableHostLifecycle)({ shutdown: () => Effect.void }),
      Layer.mock(ShutdownIntent)({ read: Effect.succeed("detach") }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
      Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
      Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
        publish: (event) =>
          Effect.sync(() => {
            const published = { ...event, sequence: events.length + 1 };
            events.push(published);
            return published;
          }),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        start: Effect.void,
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection:
            scenario === "disabled-default" ? { instanceId, model: "custom-model" } : null,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        }),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("bootstrap-environment"),
          label: "Test environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(ProjectService.ProjectService)({
        bootstrap: () =>
          scenario === "project-failure"
            ? Effect.die("project bootstrap failed")
            : scenario === "project-refused"
              ? Effect.fail(
                  new ProjectService.ProjectInvalidError({ projectId, detail: "refused folder" }),
                )
              : Effect.succeed({
                  created: true,
                  project: {
                    id: projectId,
                    title: "Project",
                    workspaceRoot: "/bootstrap-project",
                    repositoryIdentity: null,
                    faviconPath: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                    deletedAt: null,
                    defaultModelSelection:
                      scenario === "disabled-default"
                        ? { instanceId, model: "custom-model" }
                        : null,
                  },
                }),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        countThreads: () => Effect.succeed(0),
        listActiveShellIndex: () => Effect.succeed([]),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) => {
          assert.equal(input.modelSelection.instanceId, instanceId);
          return scenario === "launch-failure"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: CommandId.make("bootstrap-command"),
                  projectId,
                  cause: "test launch failure",
                }),
              )
            : Effect.fail(
                new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                  projectId,
                  instanceId,
                }),
              );
        },
      }),
      Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
        managed: false,
        protocol: undefined,
        prepareTrial: () => Effect.undefined,
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(AnalyticsService.AnalyticsService)({}),
      // No provider logins or Connect link, so startup records no owners.
      FileSystem.layerNoop({}),
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
    );
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      yield* startup.markHttpListening;
      const ready = yield* Effect.exit(startup.awaitCommandReady);
      assert.equal(Exit.isSuccess(ready), scenario !== "project-failure");
      const welcome = events.find((event) => event.type === "welcome");
      if (scenario === "project-failure") {
        assert.isUndefined(welcome);
      } else {
        assert.isDefined(welcome);
        if (welcome?.type === "welcome") {
          assert.equal(
            welcome.payload.bootstrapProjectId,
            scenario === "project-refused" ? undefined : projectId,
          );
          assert.isUndefined(welcome.payload.bootstrapThreadId);
        }
      }
    }).pipe(
      Effect.provide(ServerRuntimeStartup.layerWithOptions().pipe(Layer.provide(dependencies))),
      Effect.provideService(ServerActivation, Effect.never),
    );
    assert.deepEqual(shutdownOrder, [
      "close composer admission",
      "close",
      "drain composer exchanges",
      "retire",
      "drain",
      "reconcile",
    ]);
  }),
);

it.effect("interrupts the effect worker when awareness relay startup fails", () =>
  Effect.gen(function* () {
    const workerInterrupted = yield* Ref.make(false);
    const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

    const exit = yield* ServerRuntimeStartup.startEffectWorkerWithRelay({
      runWorker: Effect.never.pipe(Effect.ensuring(Ref.set(workerInterrupted, true))),
      startRelay: Effect.yieldNow.pipe(
        Effect.andThen(Effect.die("awareness relay startup failed")),
      ),
      workerFiberRef,
    }).pipe(Effect.exit);

    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(yield* Ref.get(workerInterrupted));
    assert.isNull(yield* Ref.get(workerFiberRef));
  }),
);

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.gen(function* () {
    const commandGate = yield* ServerRuntimeStartup.makeCommandGate;
    const failure = yield* Deferred.make<void, never>();

    const queuedCommandFiber = yield* commandGate
      .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
      .pipe(Effect.forkScoped);

    yield* commandGate.failCommandReady(
      new ServerRuntimeStartup.ServerRuntimeStartupError({
        mode: "web",
        host: "127.0.0.1",
        port: 3773,
        cause: new Error("test startup failure"),
      }),
    );

    const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
    assert.equal(error.message, "Server runtime startup failed before command readiness.");
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const git = {
      statusDetails: (cwd: string) =>
        Effect.succeed({
          isRepo: true,
          isDefaultBranch: cwd !== "/feature",
          hasUpstream: true,
          hasWorkingTreeChanges: cwd === "/dirty",
          aheadCount: cwd === "/ahead" ? 1 : 0,
          behindCount: cwd === "/current" ? 0 : 1,
        } as never),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return {
            status: "pulled" as const,
            refName: "main",
            upstreamRef: "origin/main",
          };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);

it.effect("keeps composer Stop disabled by default and drains admitted work after closing", () =>
  Effect.gen(function* () {
    const makeGate = (values: Record<string, boolean>) =>
      ServerEnvironment.PeerComposerStopGate.pipe(
        Effect.provide(
          ServerEnvironment.layerPeerComposerStopGate.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))),
          ),
        ),
      );
    assert.isFalse(yield* (yield* makeGate({})).enabled);
    const gate = yield* makeGate({ T3CODE_REMOTE_COMPOSER_STOP: true });
    const releaseSender = gate.enter?.();
    const releaseReceiver = gate.enter?.();
    assert(releaseSender && releaseReceiver && gate.drain);
    gate.close?.();
    assert.isUndefined(gate.enter?.());
    const drain = yield* Effect.forkScoped(gate.drain, { startImmediately: true });
    releaseSender();
    assert.isUndefined(drain.pollUnsafe());
    releaseReceiver();
    yield* Fiber.join(drain);
  }),
);

it.effect(
  "builds the lower Skills layer without the upper graph and shares one inventory with source proofs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-layer-" }),
      );
      const home = path.join(root, "home");
      const baseDir = path.join(root, "t3");
      const skillDir = path.join(home, ".agents", "skills", "example");
      yield* fs.makeDirectory(skillDir, { recursive: true });
      yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), "---\nname: example\n---\nSkill");

      const session = {
        sessionId: AuthSessionId.make("session-startup"),
        scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
        authority: "ordinary",
      } as const;
      const workerEvents: Array<SkillMutationWorker.SkillMutationWorkerEvent> = [];
      const sql = Layer.effectDiscard(runMigrations()).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      // Only SQL, VCS process, filesystem, config, host process and path — no inventory,
      // ActivePrompts, GitManager, TaskFolders, ProjectService, orchestration, or environment.
      const lowerDeps = Layer.mergeAll(
        sql,
        ServerConfig.layerTest(root, baseDir),
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(HostProcess.Environment, { HOME: home }),
        Layer.succeed(SkillMutationWorker.SkillMutationWorkerConfig, {
          onEvent: (event) => workerEvents.push(event),
        }),
        Layer.mock(VcsProcess.VcsProcess)({}),
      );
      const lower = layerLowerSkills.pipe(Layer.provideMerge(lowerDeps));

      yield* Effect.gen(function* () {
        const journal = yield* SkillOperationJournal.SkillOperationJournal;
        const reviews = yield* SkillOperationReviews.SkillOperationReviews;
        const worker = yield* SkillMutationWorker.SkillMutationWorker;
        const executor = yield* SkillOperationExecutor.SkillOperationExecutor;
        const setup = yield* SkillSetup.SkillSetup;
        const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
        const target = yield* SkillMutationTarget.SkillMutationTarget;
        const excludes = yield* GitSkillExcludes.GitSkillExcludes;
        const placementStore = yield* SkillPlacementStore.SkillPlacementStore;
        assert.isDefined(reviews);
        assert.isDefined(worker);
        assert.isDefined(executor);
        assert.isDefined(setup);
        assert.isDefined(excludes);
        assert.isDefined(placementStore);
        assert.strictEqual(yield* readiness.awaitReady, "ready");
        assert.strictEqual(yield* readiness.current, "ready");
        assert.deepStrictEqual(yield* journal.listHistory({ includePaths: false }), []);
        const proved = yield* target.proveDestination(session, { kind: "environment" }, "fresh");
        assert.strictEqual(proved.entry.kind, "absent");
        assert.lengthOf(workerEvents, 0);
      }).pipe(Effect.provide(lower));

      let listPackagesCalls = 0;
      let openRevisionCalls = 0;
      const sharedPackageLibrary = Layer.effect(
        PackageLibrary.PackageLibrary,
        Effect.map(PackageLibrary.PackageLibrary, (real) => ({
          ...real,
          listPackages: () => {
            listPackagesCalls += 1;
            return real.listPackages();
          },
          openRevision: (input) => {
            openRevisionCalls += 1;
            return real.openRevision(input);
          },
        })),
      ).pipe(Layer.provide(PackageLibrary.layer.pipe(Layer.provide(lowerDeps))));

      const upperDeps = Layer.mergeAll(
        lower,
        sharedPackageLibrary,
        ProjectStore.layer.pipe(Layer.provide(lowerDeps)),
        ActivePrompts.layerEmpty,
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("skills-layer-env")),
        }),
      );
      const upper = Layer.mergeAll(
        layerUpperSkills,
        layerLibraryManagement.pipe(
          Layer.provide(
            Layer.mergeAll(
              RuntimeLayer.layerEventInfrastructure,
              FetchHttpClient.layer,
              Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
              Layer.mock(WorkspacePaths.WorkspacePaths)({
                normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
              }),
              ServerSettings.layerTest(),
            ),
          ),
        ),
      ).pipe(Layer.provideMerge(upperDeps));

      yield* Effect.gen(function* () {
        const inventory = yield* SkillInventory.SkillInventory;
        const source = yield* SkillMutationSource.SkillMutationSource;
        const placements = yield* SkillPlacements.SkillPlacements;
        const changes = yield* SkillPlacementChanges;
        const libraryManagement = yield* LibraryManagement.LibraryManagement;
        const page = yield* inventory.listInventory(
          { target: { kind: "environment" }, includePlacements: true, refresh: true },
          session,
        );
        assert.deepEqual(page.placements, []);
        const row = page.rows.find((candidate) => candidate.name === "example");
        assert.isDefined(row);
        const proved = yield* source.proveSource(
          session,
          { snapshotId: page.snapshotId, copyId: row.copyId, aliasId: row.aliases[0]!.aliasId },
          { kind: "environment" },
        );
        assert.strictEqual(proved.leaf, "example");
        assert.strictEqual(proved.entry.kind, "present");
        yield* changes.notify({
          kind: "operation",
          environmentId: EnvironmentId.make("skills-layer-env"),
          projectId: null,
          logicalRootKeys: [
            skillLogicalRootKey({
              scope: "environment",
              projectId: null,
              checkoutKey: null,
              rootFamily: "neutral",
            }),
          ],
        });
        const expired = yield* SkillInventory.readSkillMutationBinding(session, {
          snapshotId: page.snapshotId,
          copyId: row.copyId,
          aliasId: row.aliases[0]!.aliasId,
        }).pipe(Effect.flip);
        assert.equal(expired.reason, "snapshot-expired");

        // Both production LibraryManagement and SkillPlacements share the single PackageLibrary instance.
        assert.deepStrictEqual(yield* libraryManagement.list(), []);
        assert.strictEqual(listPackagesCalls, 1);
        const copyPreview = yield* placements.previewCopyInstall({
          session: {
            ...session,
            scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
          },
          environmentId: EnvironmentId.make("skills-layer-env"),
          destination: { kind: "environment" },
          leaf: "missing-pkg-preview",
          ref: {
            packageId: "missing-pkg" as never,
            revisionId: `sha256:${"a".repeat(64)}` as never,
            componentId: "missing-skill" as never,
          },
        });
        assert.strictEqual(copyPreview.status, "refused");
        if (copyPreview.status === "refused") {
          assert.strictEqual(copyPreview.reason, "revision-not-found");
        }
        assert.strictEqual(openRevisionCalls, 1);
      }).pipe(Effect.provide(upper));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "settles lower Skills readiness unavailable on storage failure without deadlocking layer startup or dropping claims/inverses",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-start-err-" }),
      );
      const baseDir = path.join(root, "t3");
      const dbPath = path.join(root, "statev2.sqlite");
      const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
      );
      const baseDeps = Layer.mergeAll(
        sqlLayer,
        ServerConfig.layerTest(root, baseDir),
        Layer.succeed(HostProcess.HomeDirectory, root),
        Layer.succeed(HostProcess.Environment, { HOME: root }),
        Layer.mock(VcsProcess.VcsProcess)({}),
      );

      // Seed one pending operation with a claim and undo archive on disk.
      const reserved = yield* Effect.gen(function* () {
        const journal = yield* SkillOperationJournal.SkillOperationJournal;
        return yield* journal.reserve(
          {
            issuerSessionId: AuthSessionId.make("session-seed"),
            requestId: SkillOperationRequestId.make("req-seed"),
            targetIdentity: SkillOperationTargetIdentity.make("environment:.agents/skills:seed"),
            kind: "setup",
            preconditionDigest: "0".repeat(64),
            plan: { ok: true },
            steps: [
              {
                preimage: "pre-0",
                postimage: "post-0",
                undo: new TextEncoder().encode("saved-inverse"),
              },
            ],
          },
          {
            projectId: null,
            claims: [
              { logicalRootKey: "env:neutral", physicalRootKey: "dev:1:neutral", leafKey: null },
            ],
            checkLive: Effect.succeed(true),
          },
        );
      }).pipe(Effect.provide(SkillOperationJournal.layer.pipe(Layer.provide(baseDeps))));
      assert.strictEqual(reserved.kind, "reserved");

      const failingSql = Layer.effect(
        SqlClient.SqlClient,
        Effect.map(
          SqlClient.SqlClient,
          (realSql) =>
            new Proxy(realSql, {
              apply(target, thisArg, argArray: Parameters<SqlClient.SqlClient>) {
                const strings = argArray[0];
                if (Array.isArray(strings) && strings.join(" ").includes("skill_operations")) {
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.UnknownError({
                        cause: new Error("simulated startup storage failure"),
                      }),
                    }),
                  );
                }
                return Reflect.apply(target, thisArg, argArray);
              },
            }),
        ),
      ).pipe(Layer.provide(sqlLayer));
      const brokenLower = layerLowerSkills.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            failingSql,
            ServerConfig.layerTest(root, baseDir),
            Layer.succeed(HostProcess.HomeDirectory, root),
            Layer.succeed(HostProcess.Environment, { HOME: root }),
            Layer.mock(VcsProcess.VcsProcess)({}),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
        const executor = yield* SkillOperationExecutor.SkillOperationExecutor;
        assert.strictEqual(yield* readiness.awaitReady, "unavailable");
        assert.strictEqual(yield* readiness.current, "unavailable");
        const exit = yield* Effect.exit(
          executor.execute({
            session: {
              sessionId: AuthSessionId.make("session-seed"),
              scopes: [
                AuthOrchestrationReadScope,
                AuthFilesystemReadScope,
                AuthFilesystemWriteScope,
              ],
              authority: "ordinary",
            },
            environmentId: EnvironmentId.make("env-1"),
            reviewId: SkillOperationReviewId.make("a".repeat(32)),
            requestId: SkillOperationRequestId.make("req-after-err"),
            operationClass: "filesystem",
            direction: "forward",
            seal: () => Effect.die("must not reach seal when unavailable"),
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
          assert.strictEqual(exit.cause.reasons[0].error.reason, "placement-unavailable");
        }
      }).pipe(Effect.provide(brokenLower));

      // Verify pending row, claims, and private undo archive are preserved intact on disk.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const journal = yield* SkillOperationJournal.SkillOperationJournal;
        const ops = yield* sql<{ status: string }>`
          SELECT status FROM skill_operations WHERE op_id = ${reserved.operation.opId}
        `;
        const claims = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${reserved.operation.opId}
        `;
        assert.deepStrictEqual(ops, [{ status: "pending" }]);
        assert.strictEqual(claims[0]?.count, 1);
        const undo = yield* journal.readUndo(reserved.operation.opId, "filesystem", "continuation");
        assert.strictEqual(new TextDecoder().decode(undo.preimages[0]!), "saved-inverse");
      }).pipe(Effect.provide(SkillOperationJournal.layer.pipe(Layer.provideMerge(baseDeps))));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "registers Setup startup inspector in layerLowerSkills and classifies a pending Setup row on restart",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-setup-boot-" }),
        );
        const home = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(baseDir, { recursive: true });

        const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const deps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          Layer.mock(VcsProcess.VcsProcess)({}),
        );

        const session = {
          sessionId: AuthSessionId.make("session-setup-boot"),
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
          authority: "ordinary" as const,
        };

        // First boot: run a real environment Setup through layerLowerSkills and confirm it applies.
        const firstLower = layerLowerSkills.pipe(Layer.provideMerge(deps));
        const appliedOpId = yield* Effect.gen(function* () {
          const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
          const setup = yield* SkillSetup.SkillSetup;
          assert.strictEqual(yield* readiness.awaitReady, "ready");
          const preview = yield* setup.previewSetup({
            session,
            environmentId: EnvironmentId.make("env-boot"),
            destination: { kind: "environment" },
            includeClaudeAlias: false,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") {
            return yield* Effect.die("expected ready Setup preview");
          }
          const applied = yield* setup.applySetup({
            session,
            environmentId: EnvironmentId.make("env-boot"),
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-boot-setup"),
          });
          assert.strictEqual(applied.operation.status, "applied");
          return applied.operation.opId;
        }).pipe(Effect.provide(firstLower));

        // Simulate a crash right after all steps marked done before finish("applied"): set status back to pending.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE skill_operations
            SET status = 'pending', finished_at = NULL, finish_details_json = NULL
            WHERE op_id = ${appliedOpId}
          `;
        }).pipe(Effect.provide(sqlLayer));

        // Second boot: layerLowerSkills classifies the pending Setup row via its registered Setup inspector!
        const secondLower = layerLowerSkills.pipe(Layer.provideMerge(deps));
        yield* Effect.gen(function* () {
          const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          assert.strictEqual(yield* readiness.awaitReady, "ready");
          const settled = yield* journal.findById(appliedOpId, { includePaths: true });
          assert.strictEqual(settled?.status, "applied");
        }).pipe(Effect.provide(secondLower));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.live(
  "registers Copy and Link Install startup inspectors in layerLowerSkills without the upper graph",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-copy-boot-" }),
        );
        const home = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        yield* fs.makeDirectory(path.join(home, ".agents", "skills"), { recursive: true });
        yield* fs.makeDirectory(baseDir, { recursive: true });

        const stateDir = path.join(baseDir, "canonical-state");
        const plannedLiteral = path.join(stateDir, "library", "materialized", "v1", "demo");
        yield* fs.makeDirectory(plannedLiteral, { recursive: true });
        yield* fs.symlink(stateDir, path.join(baseDir, "userdata"));

        const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const deps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          Layer.mock(VcsProcess.VcsProcess)({}),
        );

        const session = {
          sessionId: AuthSessionId.make("session-copy-boot"),
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
          authority: "ordinary" as const,
        };

        // Seed two genuine pending Copy install operations before restart:
        // 1. cleanOpId crashed after reserve and before publishCopy ran -> settles to "unchanged".
        // 2. markedDoneOpId has publish-copy marked done on a still-pending row -> settles to "repair-required".
        const seedStores = Layer.mergeAll(
          ProjectStore.layer,
          ProjectionStoreV2.layer,
          TaskFolderStore.layer,
        ).pipe(Layer.provide(deps));
        const seedLayer = Layer.mergeAll(
          SkillOperationJournal.layer,
          SkillMutationTarget.layer,
        ).pipe(Layer.provide(Layer.mergeAll(seedStores, deps)), Layer.provideMerge(deps));
        const { cleanOpId, markedDoneOpId, linkOpId } = yield* Effect.gen(function* () {
          const targets = yield* SkillMutationTarget.SkillMutationTarget;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;

          const reservePending = Effect.fn("serverRuntimeStartupTest.reservePendingCopy")(
            function* (leaf: string, requestId: string, markFinalDone: boolean) {
              const proved = yield* targets.proveDestination(
                session,
                { kind: "environment" },
                leaf,
                {
                  observeLink: true,
                },
              );
              assert.isDefined(proved.checkoutWitness);
              const plan: CopyInstallPersistedPlan = {
                copyVersion: 1,
                mode: "install-copy",
                witness: proved.checkoutWitness!,
                leaf,
                packageId: "boot-pkg" as LibraryPackageId,
                revisionId: `sha256:${"1".repeat(64)}` as LibraryRevisionId,
                componentId: "boot-skill" as LibraryComponentId,
                provenanceKind: "frontmatter",
                portableDigest: "2".repeat(64),
                descriptorDigest: `sha256:${"3".repeat(64)}` as LibraryContentDigest,
                fileCount: 1,
                totalBytes: 64,
                git: { kind: "none", reason: "environment" },
                steps: ["publish-copy"],
              };
              const images = copyInstallStepImages(plan);
              const reserved = yield* journal.reserve(
                {
                  issuerSessionId: session.sessionId,
                  requestId: SkillOperationRequestId.make(requestId),
                  targetIdentity: proved.targetIdentity,
                  kind: "install-copy",
                  preconditionDigest: "4".repeat(64),
                  plan: {
                    executorVersion: 1,
                    reviewIdDigest: `sha256:${"5".repeat(64)}`,
                    direction: "forward",
                    operationClass: "filesystem",
                    action: "install-copy",
                    plan,
                  },
                  steps: [
                    {
                      preimage: images[0]!.preimage,
                      postimage: images[0]!.postimage,
                      undo: null,
                    },
                  ],
                },
                {
                  projectId: null,
                  claims: buildSkillRootClaims({
                    scope: "environment",
                    projectId: null,
                    checkoutKey: null,
                    boundaryIdentity: proved.boundary.identity,
                    rootFamilies: ["neutral"],
                    leafKey: skillLeafKey(leaf),
                  }),
                  checkLive: Effect.succeed(true),
                },
              );
              assert.strictEqual(reserved.kind, "reserved");
              if (markFinalDone) {
                yield* journal.markStepDone(reserved.operation.opId, 0, {
                  version: 1,
                  kind: "tree",
                  identity: { dev: "1", ino: "99" },
                  contentModeDigest: `sha256:${"6".repeat(64)}` as LibraryContentDigest,
                  descriptorDigest: plan.descriptorDigest,
                });
              }
              return reserved.operation.opId;
            },
          );

          const cleanOpId = yield* reservePending("Boot-Copy-Clean", "req-copy-boot-clean", false);
          const markedDoneOpId = yield* reservePending(
            "Boot-Copy-Done",
            "req-copy-boot-done",
            true,
          );
          const leaf = "Boot-Link";
          const link = yield* targets.proveDestination(session, { kind: "environment" }, leaf, {
            observeLink: true,
          });
          const witness = link.checkoutWitness;
          if (!witness) return assert.fail("Expected checkout witness");
          const { operation } = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-link-boot"),
              targetIdentity: link.targetIdentity,
              kind: "install-link",
              preconditionDigest: "4".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"5".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "install-link",
                plan: {
                  version: 1,
                  mode: "link",
                  action: "install-link",
                  placementId: "7".repeat(32),
                  expectedRowVersion: 0,
                  leaf,
                  witness,
                  before: { kind: "absent" },
                  plannedLiteral,
                  revision: {
                    packageId: "boot-pkg",
                    revisionId: `sha256:${"1".repeat(64)}`,
                    componentId: "boot-skill",
                    treeDigest: `sha256:${"3".repeat(64)}`,
                  },
                },
              },
              steps: [
                {
                  preimage: "absent",
                  postimage: linkImage({
                    kind: "link",
                    target: plannedLiteral,
                    identity: link.boundary.identity,
                  }),
                  undo: null,
                },
              ],
            },
            {
              projectId: null,
              claims: buildSkillRootClaims({
                ...witness,
                boundaryIdentity: link.boundary.identity,
                rootFamilies: ["neutral"],
                leafKey: skillLeafKey(leaf),
              }),
              checkLive: Effect.succeed(true),
            },
          );
          yield* fs.symlink(plannedLiteral, path.join(link.parent.path, leaf));
          return { cleanOpId, markedDoneOpId, linkOpId: operation.opId };
        }).pipe(Effect.provide(seedLayer));

        // Boot layerLowerSkills ALONE (no upper graph, no PackageLibrary, no SkillInventory).
        const lowerBoot = layerLowerSkills.pipe(Layer.provideMerge(deps));
        yield* Effect.gen(function* () {
          const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual(yield* readiness.awaitReady, "ready");
          const clean = yield* journal.findById(cleanOpId, { includePaths: true });
          const markedDone = yield* journal.findById(markedDoneOpId, { includePaths: true });
          assert.strictEqual(clean?.status, "conflict");
          assert.strictEqual(markedDone?.status, "repair-required");
          const settledLink = yield* journal.findById(linkOpId, { includePaths: true });
          assert.strictEqual(settledLink?.status, "applied");
          const placements = yield* SkillPlacementStore.SkillPlacementStore;
          const linked = Option.getOrThrow(
            yield* placements.findPlacementByLastOperationId(linkOpId),
          );
          assert.strictEqual(linked.realizations[0]?.literalTarget, plannedLiteral);
          const cleanClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${cleanOpId}
          `;
          const repairClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${markedDoneOpId}
          `;
          assert.strictEqual(cleanClaims[0]?.count, 0);
          assert.isAbove(repairClaims[0]?.count ?? 0, 0);
        }).pipe(Effect.provide(lowerBoot));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.live(
  "registers update and remove-copy startup inspectors in layerLowerSkills without the upper graph",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-c4-boot-" }),
        );
        const home = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        const updateLeafDir = path.join(home, ".agents", "skills", "Boot-Update");
        const removeLeafDir = path.join(home, ".agents", "skills", "Boot-Remove");
        yield* fs.makeDirectory(updateLeafDir, { recursive: true });
        yield* fs.makeDirectory(removeLeafDir, { recursive: true });
        yield* fs.writeFileString(path.join(updateLeafDir, "SKILL.md"), "# boot update\n");
        yield* fs.writeFileString(path.join(removeLeafDir, "SKILL.md"), "# boot remove\n");
        yield* fs.makeDirectory(baseDir, { recursive: true });

        const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const deps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          Layer.mock(VcsProcess.VcsProcess)({}),
        );
        const session = {
          sessionId: AuthSessionId.make("session-c4-boot"),
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
          authority: "ordinary" as const,
        };

        const seedStores = Layer.mergeAll(
          ProjectStore.layer,
          ProjectionStoreV2.layer,
          TaskFolderStore.layer,
        ).pipe(Layer.provide(deps));
        const seedLayer = Layer.mergeAll(
          SkillOperationJournal.layer,
          SkillMutationTarget.layer,
          SkillMutationWorker.layer.pipe(
            Layer.provide(Layer.succeed(SkillMutationWorker.SkillMutationWorkerConfig, {})),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(seedStores, deps)), Layer.provideMerge(deps));

        const { updateOpId, removeOpId } = yield* Effect.gen(function* () {
          const targets = yield* SkillMutationTarget.SkillMutationTarget;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          const worker = yield* SkillMutationWorker.SkillMutationWorker;

          // 1. Pending update crashed before quarantine mutated -> settles to "conflict".
          const updProved = yield* targets.proveDestination(
            session,
            { kind: "environment" },
            "Boot-Update",
            { observeLink: true },
          );
          const updObserved = yield* worker.observe(updProved);
          assert.strictEqual(updObserved.kind, "tree-summary");
          if (updObserved.kind !== "tree-summary") throw new Error("expected tree-summary");
          const updPlacementId = SkillPlacementStore.SkillPlacementId.make("1".repeat(32));
          const updPlan: CopyUpdatePersistedPlan = {
            copyVersion: 1,
            mode: "update-copy",
            placementId: updPlacementId,
            witness: updProved.checkoutWitness!,
            leaf: "Boot-Update",
            beforePlacement: {
              placementId: updPlacementId,
              packageId: "boot-pkg" as LibraryPackageId,
              revisionId: `sha256:${"1".repeat(64)}` as LibraryRevisionId,
              componentId: "boot-skill" as LibraryComponentId,
              installedFingerprint: updObserved.rawFingerprint,
              rowVersion: 1,
              realizationCheckoutKey: "environment",
              ownedRootId: skillPhysicalRootKey({
                boundaryIdentity: updProved.boundary.identity,
                rootFamily: "neutral",
              }),
            },
            beforeTree: {
              identity: serializeSkillIdentity(updObserved.identity),
              digest: updObserved.digest,
              descriptorDigest: updObserved.descriptorDigest,
              rawFingerprint: updObserved.rawFingerprint,
              classification: "unchanged",
            },
            afterRowVersion: 2,
            packageId: "boot-pkg" as LibraryPackageId,
            revisionId: `sha256:${"2".repeat(64)}` as LibraryRevisionId,
            componentId: "boot-skill" as LibraryComponentId,
            provenanceKind: "db-only",
            portableDigest: null,
            descriptorDigest: `sha256:${"3".repeat(64)}` as LibraryContentDigest,
            fileCount: 1,
            totalBytes: 32,
            git: { kind: "none", reason: "environment" },
            steps: ["quarantine-copy", "publish-copy", "discard-quarantine"],
          };
          const updImages = copyPersistedStepImages(updPlan);
          const updReserved = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-c4-boot-upd"),
              targetIdentity: updProved.targetIdentity,
              kind: "update",
              preconditionDigest: "a".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"b".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "update-copy",
                plan: updPlan,
              },
              steps: updImages.map((image) => ({
                preimage: image.preimage,
                postimage: image.postimage,
                undo: null,
              })),
            },
            {
              projectId: null,
              claims: buildSkillRootClaims({
                scope: "environment",
                projectId: null,
                checkoutKey: null,
                boundaryIdentity: updProved.boundary.identity,
                rootFamilies: ["neutral"],
                leafKey: skillLeafKey("Boot-Update"),
              }),
              checkLive: Effect.succeed(true),
            },
          );
          assert.strictEqual(updReserved.kind, "reserved");

          // 2. Pending remove-copy with quarantine marked done while leaf still present -> settles to "repair-required".
          const rmProved = yield* targets.proveDestination(
            session,
            { kind: "environment" },
            "Boot-Remove",
            { observeLink: true },
          );
          const rmObserved = yield* worker.observe(rmProved);
          assert.strictEqual(rmObserved.kind, "tree-summary");
          if (rmObserved.kind !== "tree-summary") throw new Error("expected tree-summary");
          const rmPlacementId = SkillPlacementStore.SkillPlacementId.make("2".repeat(32));
          const rmPlan: CopyRemovePersistedPlan = {
            copyVersion: 1,
            mode: "remove-copy",
            placementId: rmPlacementId,
            witness: rmProved.checkoutWitness!,
            leaf: "Boot-Remove",
            beforePlacement: {
              placementId: rmPlacementId,
              packageId: "boot-pkg" as LibraryPackageId,
              revisionId: `sha256:${"1".repeat(64)}` as LibraryRevisionId,
              componentId: "boot-skill" as LibraryComponentId,
              installedFingerprint: rmObserved.rawFingerprint,
              rowVersion: 1,
              realizationCheckoutKey: "environment",
              ownedRootId: skillPhysicalRootKey({
                boundaryIdentity: rmProved.boundary.identity,
                rootFamily: "neutral",
              }),
            },
            beforeTree: {
              identity: serializeSkillIdentity(rmObserved.identity),
              digest: rmObserved.digest,
              descriptorDigest: rmObserved.descriptorDigest,
              rawFingerprint: rmObserved.rawFingerprint,
              classification: "unchanged",
            },
            git: { kind: "none", reason: "environment" },
            steps: ["quarantine-copy", "discard-quarantine"],
          };
          const rmImages = copyPersistedStepImages(rmPlan);
          const rmReserved = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-c4-boot-rm"),
              targetIdentity: rmProved.targetIdentity,
              kind: "remove-copy",
              preconditionDigest: "c".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"d".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "remove-copy",
                plan: rmPlan,
              },
              steps: rmImages.map((image) => ({
                preimage: image.preimage,
                postimage: image.postimage,
                undo: null,
              })),
            },
            {
              projectId: null,
              claims: buildSkillRootClaims({
                scope: "environment",
                projectId: null,
                checkoutKey: null,
                boundaryIdentity: rmProved.boundary.identity,
                rootFamilies: ["neutral"],
                leafKey: skillLeafKey("Boot-Remove"),
              }),
              checkLive: Effect.succeed(true),
            },
          );
          assert.strictEqual(rmReserved.kind, "reserved");
          yield* journal.markStepDone(rmReserved.operation.opId, 0, {
            version: 1,
            kind: "tree",
            identity: serializeSkillIdentity(rmObserved.identity),
            contentModeDigest: rmObserved.digest,
            descriptorDigest: rmObserved.descriptorDigest,
          });
          return { updateOpId: updReserved.operation.opId, removeOpId: rmReserved.operation.opId };
        }).pipe(Effect.provide(seedLayer));

        // Boot layerLowerSkills ALONE without upper graph!
        const lowerBoot = layerLowerSkills.pipe(Layer.provideMerge(deps));
        yield* Effect.gen(function* () {
          const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual(yield* readiness.awaitReady, "ready");
          const upd = yield* journal.findById(updateOpId, { includePaths: true });
          const rm = yield* journal.findById(removeOpId, { includePaths: true });
          assert.strictEqual(upd?.status, "conflict");
          assert.strictEqual(rm?.status, "repair-required");
          const updClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${updateOpId}
          `;
          const rmClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${removeOpId}
          `;
          assert.strictEqual(updClaims[0]?.count, 0);
          assert.isAbove(rmClaims[0]?.count ?? 0, 0);
        }).pipe(Effect.provide(lowerBoot));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

it.live(
  "classifies pending Copy repair operations (restore + verified-gone acknowledge) in layerLowerSkills without the upper graph",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-c4-repair-boot-" }),
        );
        const home = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        const proj1Dir = path.join(root, "gone-project-1");
        const proj2Dir = path.join(root, "gone-project-2");
        const proj1Id = ProjectId.make("boot-repair-proj-1");
        const proj2Id = ProjectId.make("boot-repair-proj-2");

        yield* fs.makeDirectory(path.join(home, ".agents", "skills", "Boot-Restore"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(home, ".agents", "skills", "Boot-Restore", "SKILL.md"),
          "# restore\n",
        );
        yield* fs.makeDirectory(path.join(proj1Dir, ".agents", "skills", "Boot-Gone-Pending"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(proj1Dir, ".agents", "skills", "Boot-Gone-Pending", "SKILL.md"),
          "# gone 1\n",
        );
        yield* fs.makeDirectory(path.join(proj2Dir, ".agents", "skills", "Boot-Gone-Done"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(proj2Dir, ".agents", "skills", "Boot-Gone-Done", "SKILL.md"),
          "# gone 2\n",
        );
        yield* fs.makeDirectory(baseDir, { recursive: true });

        const sqlLayer = Layer.effectDiscard(
          Effect.gen(function* () {
            yield* runMigrations();
            const sql = yield* SqlClient.SqlClient;
            for (const [projectId, title, workspaceRoot] of [
              [proj1Id, "Gone 1", proj1Dir],
              [proj2Id, "Gone 2", proj2Dir],
            ] as const) {
              yield* sql`
                INSERT INTO projection_projects (
                  project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
                ) VALUES (
                  ${projectId}, ${title}, ${workspaceRoot}, '[]', '2026-12-01T00:00:00Z',
                  '2026-12-01T00:00:00Z', NULL
                )
                ON CONFLICT(project_id) DO NOTHING
              `;
            }
          }),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })));

        const deps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          VcsProcess.layer,
        );
        const session = {
          sessionId: AuthSessionId.make("session-c4-repair-boot"),
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
          authority: "ordinary" as const,
        };

        const seedStores = Layer.mergeAll(
          ProjectStore.layer,
          ProjectionStoreV2.layer,
          TaskFolderStore.layer,
        ).pipe(Layer.provide(deps));
        const seedLayer = Layer.mergeAll(
          SkillOperationJournal.layer,
          SkillMutationTarget.layer,
          SkillMutationWorker.layer.pipe(
            Layer.provide(Layer.succeed(SkillMutationWorker.SkillMutationWorkerConfig, {})),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(seedStores, deps)), Layer.provideMerge(deps));

        const stepImg = (mode: string, phase: "preimage" | "postimage", payload: unknown) =>
          copySha256Hex(`t3-skill-copy-repair:${mode}:v1\0${phase}\0${JSON.stringify(payload)}`);

        const {
          goneParentOpId,
          gonePendingAckOpId,
          goneDoneParentOpId,
          goneDoneAckOpId,
          restoreParentOpId,
          restoreDoneOpId,
        } = yield* Effect.gen(function* () {
          const targets = yield* SkillMutationTarget.SkillMutationTarget;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          const worker = yield* SkillMutationWorker.SkillMutationWorker;

          const seedRepairRequiredRemove = Effect.fn(
            "serverRuntimeStartupTest.seedRepairRequiredRemove",
          )(function* (
            destination: SkillMutationTarget.SkillMutationDestination,
            leaf: string,
            placementIdHex: string,
            reqId: string,
          ) {
            const proved = yield* targets.proveDestination(session, destination, leaf, {
              observeLink: true,
            });
            const obs = yield* worker.observe(proved);
            assert.strictEqual(obs.kind, "tree-summary");
            if (obs.kind !== "tree-summary") throw new Error("expected tree-summary");
            const placementId = SkillPlacementStore.SkillPlacementId.make(placementIdHex);
            const beforePlacement = {
              placementId,
              packageId: "boot-pkg" as LibraryPackageId,
              revisionId: `sha256:${"1".repeat(64)}` as LibraryRevisionId,
              componentId: "boot-skill" as LibraryComponentId,
              installedFingerprint: obs.rawFingerprint,
              rowVersion: 1,
              realizationCheckoutKey: proved.checkoutKey ?? "environment",
              ownedRootId: skillPhysicalRootKey({
                boundaryIdentity: proved.boundary.identity,
                rootFamily: "neutral",
              }),
            };
            const beforeTree = {
              identity: serializeSkillIdentity(obs.identity),
              digest: obs.digest,
              descriptorDigest: obs.descriptorDigest,
              rawFingerprint: obs.rawFingerprint,
              classification: "unchanged" as const,
            };
            const rmPlan: CopyRemovePersistedPlan = {
              copyVersion: 1,
              mode: "remove-copy",
              placementId,
              witness: proved.checkoutWitness!,
              leaf,
              beforePlacement,
              beforeTree,
              git: {
                kind: "none",
                reason: proved.scope === "environment" ? "environment" : "no-repository",
              },
              steps: ["quarantine-copy", "discard-quarantine"],
            };
            const rmImages = copyPersistedStepImages(rmPlan);
            const claims = buildSkillRootClaims({
              scope: proved.checkoutWitness!.scope,
              projectId: proved.projectId,
              checkoutKey: proved.checkoutKey,
              boundaryIdentity: proved.boundary.identity,
              rootFamilies: ["neutral"],
              leafKey: skillLeafKey(leaf),
            });
            const reserved = yield* journal.reserve(
              {
                issuerSessionId: session.sessionId,
                requestId: SkillOperationRequestId.make(reqId),
                targetIdentity: proved.targetIdentity,
                kind: "remove-copy",
                preconditionDigest: "a".repeat(64),
                plan: {
                  executorVersion: 1,
                  reviewIdDigest: `sha256:${"b".repeat(64)}`,
                  direction: "forward",
                  operationClass: "filesystem",
                  action: "remove-copy",
                  plan: rmPlan,
                },
                steps: rmImages.map((image) => ({
                  preimage: image.preimage,
                  postimage: image.postimage,
                  undo: null,
                })),
              },
              {
                projectId: proved.projectId,
                claims,
                checkLive: Effect.succeed(true),
              },
            );
            assert.strictEqual(reserved.kind, "reserved");
            yield* journal.finish(reserved.operation.opId, "repair-required");
            return {
              opId: reserved.operation.opId,
              proved,
              placementId,
              beforePlacement,
              beforeTree,
              claims,
            };
          });

          // 1. Verified-gone pending acknowledge (step 0 pending -> settles conflict on startup!).
          const gone1 = yield* seedRepairRequiredRemove(
            { kind: "registered", projectId: proj1Id },
            "Boot-Gone-Pending",
            "3".repeat(32),
            "req-boot-gone-parent-1",
          );
          const ackPlan1 = {
            repairVersion: 1 as const,
            mode: "repair-acknowledge" as const,
            originalOpId: gone1.opId,
            priorRepairId: null,
            originalTargetIdentity: gone1.proved.targetIdentity,
            finishDisposition: "checkout-gone" as const,
            placementEffect: "delete-before-placement" as const,
            placementId: gone1.placementId,
            witness: gone1.proved.checkoutWitness!,
            leaf: "Boot-Gone-Pending",
            observedLeafKind: "checkout-gone" as const,
            observedLeafSummary: null,
            beforePlacement: gone1.beforePlacement,
            beforeTree: gone1.beforeTree,
            publishedTarget: null,
            steps: ["record-repair-ack"] as const,
          };
          const ack1Payload = {
            step: "record-repair-ack",
            originalOpId: ackPlan1.originalOpId,
            priorRepairId: null,
            finishDisposition: "checkout-gone",
            placementEffect: "delete-before-placement",
            placementId: ackPlan1.placementId,
            boundary: ackPlan1.witness.boundaryIdentity,
            leaf: ackPlan1.leaf,
            observedLeafKind: "checkout-gone",
            observedLeafSummary: null,
          };
          const ack1Reserved = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-boot-gone-ack-1"),
              targetIdentity: SkillOperationTargetIdentity.make(
                `skill:repair:v1:ack:${gone1.opId}:none`,
              ),
              kind: "remove-copy",
              preconditionDigest: "c".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"d".repeat(64)}`,
                direction: "repair",
                operationClass: "filesystem",
                action: "repair-copy",
                plan: ackPlan1,
              },
              steps: [
                {
                  preimage: stepImg("repair-acknowledge", "preimage", ack1Payload),
                  postimage: stepImg("repair-acknowledge", "postimage", ack1Payload),
                  undo: null,
                },
              ],
            },
            {
              projectId: proj1Id,
              claims: gone1.claims,
              related: { opId: gone1.opId, purpose: "repair", mode: "acknowledge" },
              checkLive: Effect.succeed(true),
            },
          );
          assert.strictEqual(ack1Reserved.kind, "reserved");

          // 2. Verified-gone acknowledge with step 0 marked done -> settles repair-required (never auto-applies!).
          const gone2 = yield* seedRepairRequiredRemove(
            { kind: "registered", projectId: proj2Id },
            "Boot-Gone-Done",
            "4".repeat(32),
            "req-boot-gone-parent-2",
          );
          const ackPlan2 = {
            repairVersion: 1 as const,
            mode: "repair-acknowledge" as const,
            originalOpId: gone2.opId,
            priorRepairId: null,
            originalTargetIdentity: gone2.proved.targetIdentity,
            finishDisposition: "checkout-gone" as const,
            placementEffect: "delete-before-placement" as const,
            placementId: gone2.placementId,
            witness: gone2.proved.checkoutWitness!,
            leaf: "Boot-Gone-Done",
            observedLeafKind: "checkout-gone" as const,
            observedLeafSummary: null,
            beforePlacement: gone2.beforePlacement,
            beforeTree: gone2.beforeTree,
            publishedTarget: null,
            steps: ["record-repair-ack"] as const,
          };
          const ack2Payload = {
            step: "record-repair-ack",
            originalOpId: ackPlan2.originalOpId,
            priorRepairId: null,
            finishDisposition: "checkout-gone",
            placementEffect: "delete-before-placement",
            placementId: ackPlan2.placementId,
            boundary: ackPlan2.witness.boundaryIdentity,
            leaf: ackPlan2.leaf,
            observedLeafKind: "checkout-gone",
            observedLeafSummary: null,
          };
          const ack2Reserved = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-boot-gone-ack-2"),
              targetIdentity: SkillOperationTargetIdentity.make(
                `skill:repair:v1:ack:${gone2.opId}:none`,
              ),
              kind: "remove-copy",
              preconditionDigest: "e".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"f".repeat(64)}`,
                direction: "repair",
                operationClass: "filesystem",
                action: "repair-copy",
                plan: ackPlan2,
              },
              steps: [
                {
                  preimage: stepImg("repair-acknowledge", "preimage", ack2Payload),
                  postimage: stepImg("repair-acknowledge", "postimage", ack2Payload),
                  undo: null,
                },
              ],
            },
            {
              projectId: proj2Id,
              claims: gone2.claims,
              related: { opId: gone2.opId, purpose: "repair", mode: "acknowledge" },
              checkLive: Effect.succeed(true),
            },
          );
          assert.strictEqual(ack2Reserved.kind, "reserved");
          yield* journal.markStepDone(ack2Reserved.operation.opId, 0, {
            version: 1,
            kind: "repair-ack",
            disposition: "checkout-gone",
            placementId: gone2.placementId,
          });

          // 3. Pending repair-restore with step 0 marked done -> settles repair-required (never auto-applies!).
          const rest = yield* seedRepairRequiredRemove(
            { kind: "environment" },
            "Boot-Restore",
            "5".repeat(32),
            "req-boot-restore-parent",
          );
          const restorePlan = {
            repairVersion: 1 as const,
            mode: "repair-restore" as const,
            originalOpId: rest.opId,
            originalTargetIdentity: rest.proved.targetIdentity,
            witness: rest.proved.checkoutWitness!,
            leaf: "Boot-Restore",
            beforePlacement: rest.beforePlacement,
            beforeTree: rest.beforeTree,
            git: { kind: "none" as const, reason: "environment" as const },
            steps: ["restore-quarantine"] as const,
          };
          const restoreReserved = yield* journal.reserve(
            {
              issuerSessionId: session.sessionId,
              requestId: SkillOperationRequestId.make("req-boot-restore-done"),
              targetIdentity: SkillOperationTargetIdentity.make(`skill:repair:v1:fs:${rest.opId}`),
              kind: "remove-copy",
              preconditionDigest: "1".repeat(64),
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"2".repeat(64)}`,
                direction: "repair",
                operationClass: "filesystem",
                action: "repair-copy",
                plan: restorePlan,
              },
              steps: [
                {
                  preimage: stepImg("repair-restore", "preimage", {
                    step: "restore-quarantine",
                    originalOpId: rest.opId,
                    boundary: restorePlan.witness.boundaryIdentity,
                    parents: restorePlan.witness.parentIdentities,
                    leaf: restorePlan.leaf,
                    leafState: "absent",
                    quarantineState: "intact",
                    beforeIdentity: restorePlan.beforeTree.identity,
                    beforeDigest: restorePlan.beforeTree.digest,
                  }),
                  postimage: stepImg("repair-restore", "postimage", {
                    step: "restore-quarantine",
                    originalOpId: rest.opId,
                    boundary: restorePlan.witness.boundaryIdentity,
                    parents: restorePlan.witness.parentIdentities,
                    leaf: restorePlan.leaf,
                    leafState: "present",
                    quarantineState: "absent",
                    beforeIdentity: restorePlan.beforeTree.identity,
                    beforeDigest: restorePlan.beforeTree.digest,
                  }),
                  undo: null,
                },
              ],
            },
            {
              projectId: null,
              claims: rest.claims,
              related: { opId: rest.opId, purpose: "repair", mode: "filesystem" },
              checkLive: Effect.succeed(true),
            },
          );
          assert.strictEqual(restoreReserved.kind, "reserved");
          yield* journal.markStepDone(restoreReserved.operation.opId, 0, {
            version: 1,
            kind: "tree",
            identity: rest.beforeTree.identity,
            contentModeDigest: rest.beforeTree.digest,
            descriptorDigest: rest.beforeTree.descriptorDigest,
          });

          return {
            goneParentOpId: gone1.opId,
            gonePendingAckOpId: ack1Reserved.operation.opId,
            goneDoneParentOpId: gone2.opId,
            goneDoneAckOpId: ack2Reserved.operation.opId,
            restoreParentOpId: rest.opId,
            restoreDoneOpId: restoreReserved.operation.opId,
          };
        }).pipe(Effect.provide(seedLayer));

        // Remove both registered project directories so both checkouts are positively verified gone.
        yield* fs.remove(proj1Dir, { recursive: true });
        yield* fs.remove(proj2Dir, { recursive: true });

        // Boot layerLowerSkills ALONE without upper graph!
        const lowerBoot = layerLowerSkills.pipe(Layer.provideMerge(deps));
        yield* Effect.gen(function* () {
          const readiness = yield* SkillOperationExecutor.SkillOperationReadiness;
          const journal = yield* SkillOperationJournal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual(yield* readiness.awaitReady, "ready");

          assert.strictEqual(
            (yield* journal.findById(gonePendingAckOpId, { includePaths: true }))?.status,
            "conflict",
          );
          assert.strictEqual(
            (yield* journal.findById(goneDoneAckOpId, { includePaths: true }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(restoreDoneOpId, { includePaths: true }))?.status,
            "repair-required",
          );
          // Parents were never retired by startup.
          assert.strictEqual(
            (yield* journal.findById(goneParentOpId, { includePaths: true }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(goneDoneParentOpId, { includePaths: true }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(restoreParentOpId, { includePaths: true }))?.status,
            "repair-required",
          );

          const pendingAckClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${gonePendingAckOpId}
          `;
          assert.strictEqual(pendingAckClaims[0]?.count, 0);
        }).pipe(Effect.provide(lowerBoot));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
);

const fakeProcessRunnerLayer = Layer.mock(ProcessRunner.ProcessRunner)({
  run: () =>
    Effect.succeed({
      stdout: "",
      stderr: "",
      code: 1 as never,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

it.effect(
  "ServerRuntimeStartup fires onReady only after signalCommandReady and ready.publish complete",
  () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const makeStartupDeps = (failReadyPublish: boolean) =>
        Effect.gen(function* () {
          const recovery = {
            terminalizedRuns: 0,
            stoppedSessions: 0,
            closedRequests: 0,
            retiredEffects: 0,
            requeuedEffects: 0,
          };
          const imports = { importedThreadCount: 0, importedMessageCount: 0 };
          return Layer.mergeAll(
            NodeCrypto.layer,
            Path.layer,
            Layer.mock(ServerConfig.ServerConfig)({
              ...(yield* ServerConfig.deriveServerPaths("/ready-test", undefined).pipe(
                Effect.provide(Path.layer),
              )),
              baseDir: "/ready-test",
              logLevel: "Error",
              traceMinLevel: "Info",
              traceTimingEnabled: false,
              traceBatchWindowMs: 200,
              traceMaxBytes: 1024,
              traceMaxFiles: 1,
              otlpTracesUrl: undefined,
              otlpMetricsUrl: undefined,
              otlpLogsUrl: undefined,
              otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
              otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
              otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
              otelEnvironment: OtelEnvironment.none,
              staticDir: undefined,
              devAllowedOrigins: [],
              desktopBootstrapToken: undefined,
              logWebSocketEvents: false,
              tailscaleServeEnabled: false,
              tailscaleServePort: 443,
              mode: "web",
              cwd: "/ready-test",
              host: "localhost",
              port: 3773,
              devUrl: undefined,
              noBrowser: true,
              startupPresentation: "browser",
              autoBootstrapProjectFromCwd: false,
            }),
            Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
              pendingThreadCount: Effect.succeed(0),
              reconcileShells: Effect.succeed(imports),
              importPendingTranscripts: Effect.succeed(imports),
            }),
            Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
              recover: Effect.succeed(recovery),
              prepareForShutdown: Effect.void,
              reconcile: () => Effect.succeed(recovery),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({ recoverDelegatedTasks: Effect.void }),
            Layer.succeed(ServerEnvironment.PeerComposerStopGate, {
              enabled: Effect.succeed(false),
              close: () => undefined,
              drain: Effect.void,
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              ...noExactWork,
              shutdown: Effect.void,
            }),
            Layer.succeed(ExactTaskStopSettlement, {
              close: () => undefined,
              drain: Effect.void,
              activeKeys: () => [],
              reserve: () => undefined,
              claimedJob: () => undefined,
              providerClaimsBlocked: () => true,
              start: Effect.void,
            }),
            Layer.mock(PiDurableHostLifecycle.PiDurableHostLifecycle)({
              shutdown: () => Effect.void,
            }),
            Layer.mock(ShutdownIntent)({ read: Effect.succeed("detach") }),
            Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
            Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
              publish: (event) => {
                if (event.type === "ready" && failReadyPublish) {
                  return Effect.die("ready publish failed after port bind");
                }
                return Effect.sync(() => {
                  order.push(`publish:${event.type}`);
                  return { ...event, sequence: order.length };
                });
              },
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              start: Effect.void,
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getDescriptor: Effect.succeed({
                environmentId: EnvironmentId.make("ready-env"),
                label: "Ready test",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              }),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              countThreads: () => Effect.succeed(0),
              listActiveShellIndex: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
            Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
              managed: false,
              protocol: undefined,
              prepareTrial: () => Effect.undefined,
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(AnalyticsService.AnalyticsService)({}),
            FileSystem.layerNoop({}),
            Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
            Layer.mock(ExternalLauncher.ExternalLauncher)({}),
            Layer.mock(HttpServer.HttpServer)({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
            }),
          );
        });

      // 1. Happy path: onReady fires after ready.publish completes.
      const readyObserved = yield* Deferred.make<void>();
      const depsOk = yield* makeStartupDeps(false);
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* startup.awaitCommandReady;
        yield* Deferred.await(readyObserved);
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions({
            onReady: Effect.sync(() => {
              order.push("onReady");
            }).pipe(Effect.andThen(Deferred.succeed(readyObserved, undefined).pipe(Effect.asVoid))),
          }).pipe(Layer.provide(depsOk)),
        ),
        Effect.provideService(ServerActivation, Effect.never),
      );
      assert.deepStrictEqual(order, ["publish:welcome", "publish:ready", "onReady"]);

      // 2. Failure on ready.publish after markHttpListening and welcome.publish never fires onReady.
      order.length = 0;
      const aborted = yield* Deferred.make<void>();
      const readyCalledOnFailure = yield* Ref.make(false);
      const depsFail = yield* makeStartupDeps(true);
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* Deferred.await(aborted);
      }).pipe(
        Effect.provide(
          ServerRuntimeStartup.layerWithOptions({
            onReady: Ref.set(readyCalledOnFailure, true),
            abort: () => Deferred.succeed(aborted, undefined).pipe(Effect.asVoid),
          }).pipe(Layer.provide(depsFail)),
        ),
        Effect.provideService(ServerActivation, Effect.never),
      );
      assert.isFalse(yield* Ref.get(readyCalledOnFailure));
    }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "cli server admission exit codes and post-shutdown reclaim",
  (it) => {
    const makeTestConfig = Effect.fn(function* (
      fixture: { readonly baseDir: string; readonly fixtureRoot: string },
      overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
    ) {
      const derivedPaths = yield* ServerConfig.deriveServerPaths(fixture.baseDir, undefined, {
        baseDirIsExplicit: true,
      });
      return {
        ...derivedPaths,
        baseDir: fixture.baseDir,
        logLevel: "Error" as const,
        traceMinLevel: "Info" as const,
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        staticDir: undefined,
        devAllowedOrigins: [],
        desktopBootstrapToken: undefined,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        mode: "web" as const,
        cwd: fixture.fixtureRoot,
        host: "127.0.0.1",
        port: 3773,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless" as const,
        autoBootstrapProjectFromCwd: false,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    });

    const seedDatabaseWithReclaimRequest = Effect.fn(function* (
      config: ServerConfig.ServerConfig["Service"],
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* ServerConfig.ensureMinimalStateDirectory(config.stateDir);
      // Seed real V2 database cleanly under scoped layerConfig, then close it.
      yield* Effect.scoped(
        Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerConfig.pipe(
              Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
            ),
          ),
        ),
      );
      const lock = acquireLayoutLock(config.stateDir, {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      lock.release();
      const files = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
      yield* fs.writeFileString(files.request, "1\n");
      return files;
    });

    it.effect(
      "maps layout/fence refusal to exit 79 while preserving exit 78 for owner refusal and leaving pending reclaim untouched",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-cli-server-exit-", {
            createStateDir: true,
          });
          const config = yield* makeTestConfig(fixture);
          const files = yield* seedDatabaseWithReclaimRequest(config);

          // 1. Contended layout refusal -> exit 79, pending reclaim untouched.
          const maintenanceLease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
          try {
            const exit79 = yield* CliServer.runServerLifecycle(config, {
              runServer: SecretStoreAdmission.acquireLayoutAdmission({
                baseDir: config.baseDir,
                stateDir: config.stateDir,
                mode: "shared",
                busyTimeoutMs: 0,
                createIfMissing: false,
              }).pipe(Effect.asVoid),
            }).pipe(
              Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
              Effect.flip,
            );
            assert.equal(exit79._tag, "ServerSecretStoreMaintenanceError");
            assert.equal(exit79[Runtime.errorExitCode], SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE);
            assert.equal(exit79[Runtime.errorExitCode], 79);
            assert.isTrue(yield* fs.exists(files.request));
          } finally {
            maintenanceLease.release();
          }

          // 2. State-dir ownership refusal -> exit 78, pending reclaim untouched.
          const exit78 = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.fail(
              new ServerOwnership.ServerAlreadyRunningError({ stateDir: config.stateDir }),
            ),
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.flip,
          );
          assert.equal(exit78._tag, "ServerAlreadyRunningError");
          assert.equal(exit78[Runtime.errorExitCode], SERVER_EXIT_CODE_STATE_DIR_OWNED);
          assert.equal(exit78[Runtime.errorExitCode], 78);
          assert.isTrue(yield* fs.exists(files.request));

          // 3. Real command preload refusal on fenced home exits 79 across default launch, serve, and start.
          yield* fs.writeFileString(
            `${fixture.stateDir}/environment-restore-journal.json`,
            '{"version":1}\n',
          );
          const preloadLayer = Layer.mergeAll(
            fixture.hostLayer,
            fakeProcessRunnerLayer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.succeed(GlobalFlag.LogLevel, Option.none()),
          );
          const preloadError = yield* CliServer.runDefaultServerCommand({
            mode: Option.some("web"),
            port: Option.some(3773),
            host: Option.some("127.0.0.1"),
            baseDir: Option.some(fixture.baseDir),
            cwd: Option.none(),
            devUrl: Option.none(),
            noBrowser: Option.some(true),
            bootstrapFd: Option.none(),
            autoBootstrapProjectFromCwd: Option.some(false),
            logWebSocketEvents: Option.some(false),
            tailscaleServeEnabled: Option.some(false),
            tailscaleServePort: Option.none(),
            lan: Option.some(false),
          }).pipe(Effect.provide(preloadLayer), Effect.flip);
          assert.equal(preloadError._tag, "ServerSecretStoreMaintenanceError");
          if (preloadError._tag === "ServerSecretStoreMaintenanceError") {
            assert.equal(
              preloadError[Runtime.errorExitCode],
              SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
            );
          }
          const serveError = yield* Command.runWith(CliServer.serveCommand, {
            version: "0.0.0-test",
          })(["--base-dir", fixture.baseDir, "--port", "3773", "--host", "127.0.0.1"]).pipe(
            Effect.provide(preloadLayer),
            Effect.flip,
          );
          assert.equal(serveError._tag, "ServerSecretStoreMaintenanceError");
          if (serveError._tag === "ServerSecretStoreMaintenanceError") {
            assert.equal(
              serveError[Runtime.errorExitCode],
              SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
            );
          }
          const startError = yield* Command.runWith(CliServer.startCommand, {
            version: "0.0.0-test",
          })(["--base-dir", fixture.baseDir, "--port", "3773", "--host", "127.0.0.1"]).pipe(
            Effect.provide(preloadLayer),
            Effect.flip,
          );
          assert.equal(startError._tag, "ServerSecretStoreMaintenanceError");
          if (startError._tag === "ServerSecretStoreMaintenanceError") {
            assert.equal(
              startError[Runtime.errorExitCode],
              SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
            );
          }
          yield* fs.remove(`${fixture.stateDir}/environment-restore-journal.json`);
          yield* fs.writeFileString(
            `${fixture.stateDir}/.service-update-pending`,
            JSON.stringify({
              updateId: "pending-update",
              launcherBaseDir: fixture.baseDir,
            }),
          );
          const pendingError = yield* Command.runWith(CliServer.serveCommand, {
            version: "0.0.0-test",
          })(["--base-dir", fixture.baseDir, "--port", "3773", "--host", "127.0.0.1"]).pipe(
            Effect.provide(preloadLayer),
            Effect.flip,
          );
          assert.equal(pendingError._tag, "ServerSecretStoreMaintenanceError");
          if (pendingError._tag === "ServerSecretStoreMaintenanceError") {
            assert.equal(pendingError.reason, "service_update_pending");
            assert.equal(
              pendingError[Runtime.errorExitCode],
              SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
            );
          }
          assert.isTrue(yield* fs.exists(files.request));
        }),
    );

    it.effect.each([
      "closed",
      "backpressure",
      "throws",
      "callback error",
      "disconnect",
      "no callback",
    ] as const)("preserves exit 79 when the maintenance IPC channel is %s", (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-maintenance ipc &-", {
          createStateDir: true,
        });
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${fixture.stateDir}/environment-restore-journal.json`, "{}");
        const sent = Promise.withResolvers<void>();
        const onDisconnect = new Set<(...args: ReadonlyArray<unknown>) => void>();
        const error = yield* Command.runWith(CliServer.serveCommand, {
          version: "0.0.0-test",
        })(["--base-dir", fixture.baseDir, "--port", "3773", "--host", "127.0.0.1"]).pipe(
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              fakeProcessRunnerLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.succeed(GlobalFlag.LogLevel, Option.none()),
            ),
          ),
          Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, {
            connected: scenario !== "closed",
            send: (message, callback) => {
              assert.deepEqual(message, {
                type: "secret-store-maintenance",
                reason: "restore_journal",
              });
              sent.resolve();
              if (scenario === "throws") throw new Error("fixture channel closed");
              if (scenario === "callback error") callback?.(new Error("fixture callback failure"));
              return scenario !== "backpressure";
            },
            on: (event, listener) => {
              if (event === "disconnect") onDisconnect.add(listener);
            },
            off: (event, listener) => {
              if (event === "disconnect") onDisconnect.delete(listener);
            },
          }),
          Effect.flip,
          Effect.forkScoped,
        );
        if (scenario !== "closed") yield* Effect.promise(() => sent.promise);
        if (scenario === "disconnect") for (const listener of onDisconnect) listener();
        yield* TestClock.adjust(scenario === "no callback" ? "1 second" : "0 millis");
        assert.isDefined(
          error.pollUnsafe(),
          "the command is still waiting on its maintenance message",
        );
        const refusal = yield* Fiber.join(error);
        assert.equal(refusal._tag, "ServerSecretStoreMaintenanceError");
        if (refusal._tag === "ServerSecretStoreMaintenanceError") {
          assert.equal(refusal[Runtime.errorExitCode], SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE);
        }
        assert.include(refusal.message, `t3 backup recover --base-dir '${fixture.baseDir}'`);
        assert.equal(onDisconnect.size, 0);
      }),
    );

    it.effect(
      "leaves pending reclaim untouched on post-bind startup failure, pre-ready interrupt, post-ready failure, and unexpected desktop launcher loss",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-cli-server-no-reclaim-", {
            createStateDir: true,
          });
          const config = yield* makeTestConfig(fixture, {
            mode: "desktop",
            desktopBootstrapToken: "desktop-token",
          });
          const files = yield* seedDatabaseWithReclaimRequest(config);

          // 1. Post-bind startup failure (never marks ready).
          const startupFailExit = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.fail(
              new ServerRuntimeStartup.ServerRuntimeStartupError({
                mode: "desktop",
                host: "127.0.0.1",
                port: 3773,
                cause: new Error("failed after bind"),
              }),
            ),
            awaitServiceLauncherStop: Effect.never,
            awaitLauncherLoss: Effect.never,
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(startupFailExit));
          assert.isTrue(yield* fs.exists(files.request));

          // 2. Pre-ready commanded Stop interrupt.
          const stopNow = yield* Deferred.make<void>();
          const preReadyExit = yield* CliServer.runServerLifecycle(config, {
            runServer: Deferred.succeed(stopNow, undefined).pipe(Effect.andThen(Effect.never)),
            awaitServiceLauncherStop: Deferred.await(stopNow),
            awaitLauncherLoss: Effect.never,
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );
          assert.isTrue(
            Exit.isFailure(preReadyExit) && Cause.hasInterruptsOnly(preReadyExit.cause),
          );
          assert.isTrue(yield* fs.exists(files.request));

          // 3. Defective/failed run after marking ready.
          const defectExit = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.gen(function* () {
              const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
              yield* readiness.markReady;
              return yield* Effect.die("unexpected server crash");
            }),
            awaitServiceLauncherStop: Effect.never,
            awaitLauncherLoss: Effect.never,
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(defectExit) && !Cause.hasInterruptsOnly(defectExit.cause));
          assert.isTrue(yield* fs.exists(files.request));

          // 4. Unexpected desktop launcher loss even after marking ready.
          const lossNow = yield* Deferred.make<void>();
          const launcherLossExit = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.gen(function* () {
              const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
              yield* readiness.markReady;
              yield* Deferred.succeed(lossNow, undefined);
              return yield* Effect.never;
            }),
            awaitServiceLauncherStop: Effect.never,
            awaitLauncherLoss: Deferred.await(lossNow),
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );
          assert.isTrue(
            Exit.isFailure(launcherLossExit) && Cause.hasInterruptsOnly(launcherLossExit.cause),
          );
          assert.isTrue(yield* fs.exists(files.request));
        }),
    );

    it.effect(
      "ready clean Stop releases DB/store/layout/owner before admitted exclusive reclaim, and preserves marker if busy",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-cli-server-reclaim-", {
            createStateDir: true,
          });
          const config = yield* makeTestConfig(fixture);
          const files = yield* seedDatabaseWithReclaimRequest(config);

          // 1. If another shared borrower holds layout after Stop, reclaim skips without consuming marker.
          const externalShared = acquireLayoutLock(fixture.stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
          try {
            const stopBusy = yield* Deferred.make<void>();
            const busyExit = yield* CliServer.runServerLifecycle(config, {
              runServer: Effect.scoped(
                Effect.gen(function* () {
                  yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
                  yield* SecretStoreAdmission.acquireLayoutAdmission({
                    baseDir: config.baseDir,
                    stateDir: config.stateDir,
                    mode: "shared",
                    busyTimeoutMs: 0,
                    createIfMissing: false,
                  });
                  const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
                  yield* readiness.markReady;
                  yield* Deferred.succeed(stopBusy, undefined);
                  return yield* Effect.never;
                }),
              ),
              awaitServiceLauncherStop: Deferred.await(stopBusy),
              awaitLauncherLoss: Effect.never,
            }).pipe(
              Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
              Effect.exit,
            );
            assert.isTrue(Exit.isFailure(busyExit) && Cause.hasInterruptsOnly(busyExit.cause));
            // Request marker was NOT consumed because exclusive admission could not be acquired.
            assert.isTrue(yield* fs.exists(files.request));
          } finally {
            externalShared.release();
          }

          // 2. When no other borrower holds layout, clean Stop releases server owner + layout,
          // then reclaim acquires maintenance owner + exclusive layout and compacts the DB.
          const stopClean = yield* Deferred.make<void>();
          const closedOrder: Array<string> = [];
          const cleanExit = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.scoped(
              Effect.gen(function* () {
                yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedOrder.push("owner-closed");
                  }),
                );
                yield* SecretStoreAdmission.acquireLayoutAdmission({
                  baseDir: config.baseDir,
                  stateDir: config.stateDir,
                  mode: "shared",
                  busyTimeoutMs: 0,
                  createIfMissing: false,
                });
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedOrder.push("layout-closed");
                  }),
                );
                const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
                yield* readiness.markReady;
                yield* Deferred.succeed(stopClean, undefined);
                return yield* Effect.never;
              }),
            ),
            awaitServiceLauncherStop: Deferred.await(stopClean),
            awaitLauncherLoss: Effect.never,
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(cleanExit) && Cause.hasInterruptsOnly(cleanExit.cause));
          assert.deepStrictEqual(closedOrder, ["layout-closed", "owner-closed"]);
          assert.isFalse(yield* fs.exists(files.request));
          assert.isFalse(yield* fs.exists(files.failure));

          // Verify both maintenance owner and exclusive layout were released after reclaim.
          const afterLock = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
          afterLock.release();
          yield* Effect.scoped(
            ServerOwnership.acquireMaintenanceOwnership(config.serverRuntimeStatePath),
          ).pipe(Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)));
        }),
    );

    it.effect(
      "does not trigger reclaim when a scoped server finalizer defects during commanded Stop",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-cli-server-finalizer-defect-", {
            createStateDir: true,
          });
          const config = yield* makeTestConfig(fixture);
          const files = yield* seedDatabaseWithReclaimRequest(config);

          const stopNow = yield* Deferred.make<void>();
          const exit = yield* CliServer.runServerLifecycle(config, {
            runServer: Effect.scoped(
              Effect.gen(function* () {
                yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
                yield* SecretStoreAdmission.acquireLayoutAdmission({
                  baseDir: config.baseDir,
                  stateDir: config.stateDir,
                  mode: "shared",
                  busyTimeoutMs: 0,
                  createIfMissing: false,
                });
                yield* Effect.addFinalizer(() => Effect.die("db close defect"));
                const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
                yield* readiness.markReady;
                yield* Deferred.succeed(stopNow, undefined);
                return yield* Effect.never;
              }),
            ),
            awaitServiceLauncherStop: Deferred.await(stopNow),
            awaitLauncherLoss: Effect.never,
          }).pipe(
            Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
            Effect.exit,
          );

          assert.isTrue(yield* fs.exists(files.request));
          assert.isTrue(Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause));
        }),
    );

    it.effect("preserves original clean Stop exit when the first reclaim marker probe fails", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture("t3-cli-server-probe-error-", {
          createStateDir: true,
        });
        const config = yield* makeTestConfig(fixture);
        const files = yield* seedDatabaseWithReclaimRequest(config);

        const stopNow = yield* Deferred.make<void>();
        let failRequestProbe = false;
        const failingProbeFs = FileSystem.make({
          ...fs,
          access: (targetPath, options) =>
            failRequestProbe && targetPath === files.request
              ? Effect.die(new Error("marker probe EIO"))
              : fs.access(targetPath, options),
        });

        const exit = yield* CliServer.runServerLifecycle(config, {
          runServer: Effect.scoped(
            Effect.gen(function* () {
              const readiness = yield* ServerRuntimeStartup.ServerReclaimReadiness;
              yield* readiness.markReady;
              failRequestProbe = true;
              yield* Deferred.succeed(stopNow, undefined);
              return yield* Effect.never;
            }),
          ),
          awaitServiceLauncherStop: Deferred.await(stopNow),
          awaitLauncherLoss: Effect.never,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, failingProbeFs),
          Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
          Effect.exit,
        );

        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
        assert.isTrue(yield* fs.exists(files.request));
      }),
    );
  },
);
