import { noExactWork } from "./orchestration-v2/testkit/ProviderSessionManagerFixtures.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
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
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { HttpServer } from "effect/http";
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
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunch from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";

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
          assert.isTrue(yield* fs.exists(files.request));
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
