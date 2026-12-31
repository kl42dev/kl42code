import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AntigravitySettings,
  ClaudeSettings,
  EnvironmentId,
  type CodexSettings,
  ProviderDriverKind,
  type ContextPolicyCapability,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  SecretProviderId,
  SettingsSecretValue,
  type SecretReference,
} from "@t3tools/contracts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { providerConversationRollbackSupport } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server";
import { ModelCatalog } from "@t3tools/provider-core/server/ModelCatalog";
import { OpenCodeRuntime } from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import { PiDurableSettings } from "@t3tools/provider-pi-durable/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ClaudeDriver,
  qualifyClaudeContextPolicy,
  type ClaudeDriverEnv,
} from "./Drivers/ClaudeDriver.ts";
import { checkClaudeProviderStatus, type ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import {
  CLAUDE_FIRST_PARTY_ENDPOINT,
  isClaudeContextPolicyRouteQualified,
  readClaudeContextPolicyRoute,
  readClaudeEndpointStatus,
} from "./providerEndpointStatus.ts";
import { readClaudeLaunchArgSettings } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { AntigravityInstallation } from "./AntigravityInstallation.ts";
import { resolveContextFiles } from "@t3tools/provider-core/server/contextFiles";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistryDriver.configSchema);
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  reportClientActivity: () => Effect.void,
  removeRpcClient: () => Effect.void,
  snapshot: Effect.succeed({
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: TEST_EPOCH,
    },
    leases: [],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: true,
    updatedAt: TEST_EPOCH,
  }),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
});

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".t3-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-instance-registry-test",
  }).pipe(
    Layer.provideMerge(
      Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
        endpoint: Effect.succeed("unused-private-pipe"),
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      Layer.effect(
        HostProcess.HomeDirectory,
        FileSystem.FileSystem.use((fileSystem) =>
          fileSystem.makeTempDirectoryScoped({ prefix: "t3-provider-registry-home-" }),
        ).pipe(Effect.orDie),
      ).pipe(Layer.provide(NodeServices.layer)),
    ),
    Layer.provideMerge(
      Layer.mock(CodexInstallation.CodexInstallation)({
        managedDirectory: "unused-managed-installation",
      }),
    ),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(SecretResolver.SecretResolver)({})),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
        ),
      }),
    ),
    Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(layerTestHttpClient),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    Layer.provideMerge(ProviderLatestVersions.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ProviderInstallationGate.layer),
    Layer.provideMerge(ModelManifest.layerTest),
    Layer.provideMerge(ResetCreditCoordinator.layerTest),
  );
  const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );

  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["replacement", "removal"] as const)(
    "hides retired instances during reconcile (%s)",
    (scenario) =>
      Effect.gen(function* () {
        let closed = 0;
        const replacementStarted = yield* Deferred.make<void>();
        const releaseReplacement = yield* Deferred.make<void>();
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              if (input.displayName === "Second") {
                yield* Deferred.succeed(replacementStarted, undefined);
                yield* Deferred.await(releaseReplacement);
              }
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const retiredId = ProviderInstanceId.make("retired");
        const siblingId = ProviderInstanceId.make("sibling");
        const nextId = scenario === "replacement" ? retiredId : ProviderInstanceId.make("new");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [retiredId]: entry, [siblingId]: entry },
        });
        const sibling = yield* registry.getInstance(siblingId);
        const reconcile = yield* mutator
          .reconcile({
            [siblingId]: entry,
            [nextId]: {
              ...entry,
              displayName: "Second",
              config: makeCodexConfig({ customModels: ["replacement-model"] }),
            },
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(replacementStarted);
        expect(closed).toBe(1);
        expect(yield* registry.getInstance(retiredId)).toBeUndefined();
        expect(yield* registry.listInstances).toEqual([sibling]);
        yield* Deferred.succeed(releaseReplacement, undefined);
        yield* Fiber.join(reconcile);
        expect((yield* registry.getInstance(nextId))?.displayName).toBe("Second");
        expect(yield* registry.getInstance(siblingId)).toBe(sibling);
        expect(closed).toBe(1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes static capabilities for every production driver without a session", () =>
    Effect.gen(function* () {
      const drivers = BUILT_IN_DRIVERS.map((driver) => ({
        ...driver,
        create: () => Effect.die("a blocked provider must not start"),
      }));
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers,
        configMap: Object.fromEntries(
          drivers.map(({ driverKind }) => [driverKind, { driver: driverKind }]),
        ),
        blockedReason: () => "Test policy disables runtime creation.",
      });
      const snapshots = yield* registry.listUnavailable;
      expect(snapshots).toHaveLength(drivers.length);
      for (const { driverKind: kind } of drivers) {
        const capabilities = snapshots.find((snapshot) => snapshot.driver === kind)?.capabilities;
        expect(capabilities, kind).toBeDefined();
        expect(Object.values(capabilities?.skills ?? {}), kind).not.toContain("unknown");
        if (capabilities?.skills !== undefined) {
          expect(Object.keys(capabilities.skills), kind).not.toHaveLength(0);
        }
      }
    }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({}))),
  );

  it.effect.each([
    ["native", "2.0.0", true, false],
    ["native", "1.0.0", false, false],
    ["native", null, false, false],
    ["t3", "2.0.0", true, false],
    ["t3", "1.0.0", false, false],
    ["t3", "2.0.0", true, true],
  ] as const)(
    "gates %s thread policy for version %s (verified %s, adapter-owned %s)",
    ([mode, version, verified, adapterOwnsPolicy]) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("policy-fixture");
        const driverKind = ProviderDriverKind.make("policy-fixture");
        const declared: ContextPolicyCapability =
          mode === "native"
            ? {
                mode,
                scope: "request",
                applies: "nextRequest",
                thresholds: 2,
                canDisableRoutine: true,
              }
            : {
                mode,
                scope: "thread",
                applies: "turnBoundary",
                thresholds: 1,
                canDisableRoutine: false,
              };
        const raw = {
          instanceId,
          driver: driverKind,
          enabled: true,
          installed: true,
          version,
          status: "ready",
          auth: { status: "authenticated" },
          models: [],
          checkedAt: DateTime.formatIso(TEST_EPOCH),
        } as const;
        const read = Effect.succeed(raw);
        const driver: AnyProviderDriver = {
          driverKind,
          metadata: { displayName: "Policy fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          getStaticCapabilities: () => ({
            context: {
              manualCompaction: true,
              autoCompaction: { mode: "native", scope: "session", threadPolicy: declared },
            },
          }),
          assessNativeThreadContextPolicy: ({ snapshot, declaration }) =>
            snapshot.version === "2.0.0" ? declaration : undefined,
          create: () =>
            Effect.succeed({
              instanceId,
              enabled: true,
              snapshot: { getSnapshot: read, refresh: read, streamChanges: Stream.make(raw) },
              snapshotForCwd: () => read,
              orchestrationAdapter: {
                instanceId,
                driver: driverKind,
                ...(adapterOwnsPolicy ? { threadContextPolicy: Effect.undefined } : {}),
              },
            } as unknown as ProviderInstance),
        };
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: { driver: driverKind } },
        });
        const instance = (yield* registry.getInstance(instanceId))!;
        const policy = verified ? declared : undefined;
        for (const snapshot of [
          yield* instance.snapshot.getSnapshot,
          yield* instance.snapshot.refresh,
          ...(yield* Stream.runCollect(instance.snapshot.streamChanges)),
          yield* instance.snapshotForCwd!("/fixture"),
        ]) {
          expect(snapshot.capabilities?.context?.manualCompaction).toBe(true);
          expect(snapshot.capabilities?.context?.autoCompaction).toMatchObject({
            mode: "native",
            scope: "session",
          });
          expect(snapshot.capabilities?.context?.autoCompaction?.threadPolicy).toEqual(policy);
        }
        expect(yield* instance.orchestrationAdapter.threadContextPolicy!).toEqual(
          adapterOwnsPolicy ? undefined : policy,
        );
      }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({}))),
  );

  it.effect.each([
    ["ready", true, true, true],
    ["warning", true, true, false],
    ["error", true, true, false],
    ["ready", false, true, false],
    ["ready", true, false, false],
  ] as const)(
    "assesses a versionless bundled-SDK thread policy (%s, installed=%s, enabled=%s -> %s)",
    ([status, installed, enabled, qualified]) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("versionless-policy-fixture");
        const driverKind = ProviderDriverKind.make("versionless-policy-fixture");
        const declared: ContextPolicyCapability = {
          mode: "t3",
          scope: "thread",
          applies: "turnBoundary",
          thresholds: 1,
          canDisableRoutine: false,
          nativeMayCompactEarlier: true,
        };
        const raw = {
          instanceId,
          driver: driverKind,
          enabled,
          installed,
          version: null,
          status,
          auth: { status: status === "ready" ? ("authenticated" as const) : ("unknown" as const) },
          models: [],
          checkedAt: DateTime.formatIso(TEST_EPOCH),
        } as const;
        const read = Effect.succeed(raw);
        const driver: AnyProviderDriver = {
          driverKind,
          metadata: { displayName: "Versionless SDK fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          getStaticCapabilities: () => ({
            context: {
              manualCompaction: true,
              autoCompaction: { mode: "native", threadPolicy: declared },
            },
          }),
          assessNativeThreadContextPolicy: ({ snapshot, declaration }) =>
            snapshot.enabled && snapshot.installed && snapshot.status === "ready"
              ? declaration
              : undefined,
          create: () =>
            Effect.succeed({
              instanceId,
              enabled,
              snapshot: { getSnapshot: read, refresh: read, streamChanges: Stream.make(raw) },
              snapshotForCwd: () => read,
              orchestrationAdapter: { instanceId, driver: driverKind },
            } as unknown as ProviderInstance),
        };
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: { driver: driverKind, enabled } },
        });
        const instance = (yield* registry.getInstance(instanceId))!;
        const expectedPolicy = qualified ? declared : undefined;
        expect(
          (yield* instance.snapshot.getSnapshot).capabilities?.context?.autoCompaction
            ?.threadPolicy,
        ).toEqual(expectedPolicy);
        expect(yield* instance.orchestrationAdapter.threadContextPolicy!).toEqual(expectedPolicy);
      }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({}))),
  );

  it.effect.each(BUILT_IN_DRIVERS.map((driver) => [driver.driverKind, driver] as const))(
    "matches %s adapter policy before a session",
    ([kind, driver]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const settings =
          kind === "acpRegistry"
            ? decodeAcpRegistrySettings({ agentId: "github-copilot-cli" })
            : driver.defaultConfig();
        const instance = yield* driver
          .create({
            instanceId: ProviderInstanceId.make(kind),
            displayName: undefined,
            config: settings,
            enabled: false,
            environment: [],
          })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("Unexpected provider process")),
            ),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected provider HTTP request")),
            ),
          );
        const policy = yield* instance.orchestrationAdapter.getCapabilities();
        const capabilities = driver.getStaticCapabilities?.(settings);
        expect(capabilities?.delivery).toEqual({
          // Antigravity learns native steering at the ACP handshake.
          ...(kind === "antigravity" ? {} : { steer: policy.turns.supportsActiveSteering }),
          restart: policy.turns.supportsSteeringByInterruptRestart,
          queue: policy.turns.supportsQueuedMessages,
        });
        expect(capabilities?.durability?.pendingRequestsSurviveRestart).toBe(
          policy.sessions.pendingRequestsSurviveRestart,
        );
        expect(capabilities?.conversationRollback).toBe(
          providerConversationRollbackSupport(policy) === "supported",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerTest,
            Layer.mock(ProcessRunner.ProcessRunner)({}),
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
            Layer.mock(AntigravityInstallation)({
              managedDirectory: "unused-managed-installation",
            }),
            Layer.mock(OpenCodeRuntime)({
              createOpenCodeSdkClient: () => {
                throw new Error("Unexpected OpenCode SDK client");
              },
            }),
            Layer.mock(ModelCatalog)({
              current: () => Effect.undefined,
              bundled: () => undefined,
              refreshInBackground: Effect.void,
            }),
          ),
        ),
      ),
  );

  it("leaves per-agent ACP capabilities unknown until an agent is configured", () => {
    for (const settings of [
      AcpRegistryDriver.defaultConfig(),
      decodeAcpRegistrySettings({ source: "registry", commandPath: "/tools/copilot" }),
      decodeAcpRegistrySettings({ source: "local", agentId: "glm-acp-agent" }),
      undefined,
    ]) {
      const capabilities = AcpRegistryDriver.getStaticCapabilities?.(settings);
      expect(capabilities?.delivery).not.toHaveProperty("restart");
      expect(capabilities?.usage?.tokens).toBeUndefined();
    }
  });

  it.effect(
    "withholds OMP native threadContextPolicy from snapshot and adapter until a release is qualified",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const ompDriver = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "omp");
        expect(ompDriver).toBeDefined();
        const staticPolicy = ompDriver!.getStaticCapabilities?.(ompDriver!.defaultConfig())?.context
          ?.autoCompaction?.threadPolicy;
        expect(staticPolicy).toMatchObject({
          mode: "native",
          thresholds: 1,
          canDisableRoutine: false,
          scope: "process",
          applies: "nextSession",
        });
        const spawner = ChildProcessSpawner.make((command) => {
          const isVersion =
            command._tag === "StandardCommand" && command.args.includes("--version");
          if (isVersion) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(999_999_999),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.succeed(new TextEncoder().encode("19.1.0\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.fail(new Error("Unexpected non-version process") as never);
        });
        const instanceId = ProviderInstanceId.make("omp");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ompDriver!],
          configMap: {
            [instanceId]: {
              driver: ProviderDriverKind.make("omp"),
              enabled: true,
            },
          },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Unexpected provider HTTP request")),
          ),
        );
        const instance = (yield* registry.getInstance(instanceId))!;
        const initial = yield* instance.snapshot.getSnapshot;
        expect(initial.capabilities?.context?.autoCompaction?.threadPolicy).toBeUndefined();
        const refreshed = yield* instance.snapshot.refresh;
        expect(refreshed.enabled).toBe(true);
        expect(refreshed.installed).toBe(true);
        expect(refreshed.version).toBe("19.1.0");
        expect(refreshed.capabilities?.context?.manualCompaction).toBe(true);
        expect(refreshed.capabilities?.context?.autoCompaction?.mode).toBe("native");
        expect(refreshed.capabilities?.context?.autoCompaction?.threadPolicy).toBeUndefined();
        expect(yield* instance.orchestrationAdapter.threadContextPolicy!).toBeUndefined();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerTest,
            Layer.mock(ProcessRunner.ProcessRunner)({}),
            Layer.mock(SecretResolver.SecretResolver)({}),
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
            Layer.mock(AntigravityInstallation)({
              managedDirectory: "unused-managed-installation",
            }),
            Layer.mock(OpenCodeRuntime)({
              createOpenCodeSdkClient: () => {
                throw new Error("Unexpected OpenCode SDK client");
              },
            }),
            Layer.mock(ModelCatalog)({
              current: () => Effect.undefined,
              bundled: () => undefined,
              refreshInBackground: Effect.void,
            }),
          ),
        ),
      ),
  );

  it("omits static cost for ACP agents without a cost-reporting fixture", () => {
    for (const driver of BUILT_IN_DRIVERS) {
      if (!["antigravity", "fx", "grok", "kiro", "acpRegistry"].includes(driver.driverKind)) {
        continue;
      }
      const capabilities = driver.getStaticCapabilities?.(driver.defaultConfig());
      expect(capabilities?.usage?.costSource, driver.driverKind).toBeUndefined();
    }
    const glm = decodeAcpRegistrySettings({ agentId: "glm-acp-agent" });
    expect(AcpRegistryDriver.getStaticCapabilities?.(glm)?.usage?.costSource).toBeUndefined();
  });

  it.effect("treats an explicit in-config enabled:false as disabling despite the envelope", () =>
    Effect.gen(function* () {
      const staleId = ProviderInstanceId.make("codex_stale");
      const configMap: ProviderInstanceConfigMap = {
        [staleId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: makeCodexConfig({ enabled: false }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap,
      });

      const instance = yield* registry.getInstance(staleId);
      expect(instance).toBeDefined();
      expect(instance!.enabled).toBe(false);
      const snapshot = yield* instance!.snapshot.getSnapshot;
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.capabilities?.delivery).toEqual({ steer: true, restart: true, queue: true });
      expect((yield* instance!.snapshot.refresh).capabilities).toEqual(snapshot.capabilities);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["existing", "managed"] as const)(
    "lists the shared AGENTS.md through the %s Codex shadow home",
    (setupMode) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
        const home = path.join(root, "home");
        const sharedHome = path.join(root, "shared");
        const shadowHome = path.join(root, "shadow");
        const cwd = path.join(root, "workspace");
        yield* fileSystem.makeDirectory(home);
        yield* fileSystem.makeDirectory(sharedHome);
        yield* fileSystem.makeDirectory(shadowHome);
        yield* fileSystem.makeDirectory(path.join(cwd, ".git"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(sharedHome, "AGENTS.md"), "shared rules");
        yield* fileSystem.writeFileString(path.join(sharedHome, "other.md"), "unrelated");
        yield* fileSystem.symlink(
          path.join(sharedHome, "AGENTS.md"),
          path.join(shadowHome, "AGENTS.md"),
        );
        const instanceId = ProviderInstanceId.make("codex-shadow");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [CodexDriver],
          configMap: {
            [instanceId]: {
              driver: CodexDriver.driverKind,
              enabled: false,
              config: makeCodexConfig({
                setupMode,
                homePath: sharedHome,
                shadowHomePath: shadowHome,
              }),
            },
          },
        });
        const instance = yield* registry.getInstance(instanceId);
        expect(instance?.contextFiles).toBe(CodexDriver.contextFiles);
        expect(instance?.contextFilesConfig).toMatchObject({
          userConfigDir: shadowHome,
          sharedUserConfigDir: sharedHome,
        });

        const list = resolveContextFiles({
          cwd,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
          declaration: instance!.contextFiles!,
          ...instance!.contextFilesConfig,
          includeHostEntries: true,
        });
        const result = yield* list;
        expect(result.files).toMatchObject([
          {
            scope: "user",
            path: path.join(shadowHome, "AGENTS.md"),
            skipped: false,
            sizeBytes: 12,
          },
        ]);
        yield* fileSystem.remove(path.join(shadowHome, "AGENTS.md"));
        yield* fileSystem.symlink(
          path.join(sharedHome, "other.md"),
          path.join(shadowHome, "AGENTS.md"),
        );
        expect((yield* list).files).toMatchObject([
          { scope: "user", skipped: true, sizeBytes: null, skipReason: "outside-allowed-roots" },
        ]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Codex and Claude readiness probes from configured tilde paths", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();

      const codexId = ProviderInstanceId.make("codex_tilde");
      const claudeId = ProviderInstanceId.make("claude_tilde");
      const configMap: ProviderInstanceConfigMap = {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          environment: [
            {
              name: "T3_CODEX_COLLAB_SCRIPT",
              value: fixtures.codexScriptPath,
              sensitive: false,
            },
          ],
          config: makeCodexConfig({ enabled: true, binaryPath: fixtures.codexBinaryPath }),
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap,
      });
      const codex = yield* registry.getInstance(codexId);
      const claude = yield* registry.getInstance(claudeId);
      expect(codex).toBeDefined();
      expect(claude).toBeDefined();

      const [codexSnapshot, claudeSnapshot] = yield* Effect.all(
        [codex!.snapshot.refresh, claude!.snapshot.refresh],
        { concurrency: "unbounded" },
      );
      expect(codexSnapshot).toMatchObject({ status: "ready", installed: true, version: "0.0.0" });
      expect(claudeSnapshot).toMatchObject({
        status: "ready",
        installed: true,
        version: "2.1.219",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("offers account sign-in only to instances on the vendor's own endpoint", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sign-in-home-" });
      const endpointUrl = "https://gateway.example.test/v1";
      const codex = ProviderDriverKind.make("codex");
      const claude = ProviderDriverKind.make("claudeAgent");
      const baseUrl = (name: string) => [{ name, value: endpointUrl, sensitive: false }];
      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap: {
          [ProviderInstanceId.make("codex_own")]: {
            driver: codex,
            config: makeCodexConfig({ homePath }),
          },
          [ProviderInstanceId.make("codex_endpoint")]: {
            driver: codex,
            config: makeCodexConfig({ homePath, endpointUrl }),
          },
          [ProviderInstanceId.make("codex_proxy")]: {
            driver: codex,
            environment: baseUrl("OPENAI_BASE_URL"),
            config: makeCodexConfig({ homePath }),
          },
          [ProviderInstanceId.make("codex_managed_endpoint")]: {
            driver: codex,
            config: makeCodexConfig({ homePath, endpointUrl, setupMode: "managed" }),
          },
          [ProviderInstanceId.make("claude_own")]: {
            driver: claude,
            config: makeClaudeConfig({ homePath }),
          },
          [ProviderInstanceId.make("claude_endpoint")]: {
            driver: claude,
            config: makeClaudeConfig({ homePath, endpointUrl }),
          },
          [ProviderInstanceId.make("claude_proxy")]: {
            driver: claude,
            environment: baseUrl("ANTHROPIC_BASE_URL"),
            config: makeClaudeConfig({ homePath }),
          },
        },
      });
      const signIn = (id: string) =>
        Effect.gen(function* () {
          const instance = yield* registry.getInstance(ProviderInstanceId.make(id));
          const snapshot = yield* instance!.snapshot.getSnapshot;
          return [snapshot.setup?.canAuthenticate, instance!.auth !== undefined];
        });
      expect(yield* signIn("codex_own")).toEqual([true, true]);
      expect(yield* signIn("codex_endpoint")).toEqual([false, false]);
      expect((yield* signIn("codex_proxy"))[0]).toBe(false);
      // Its settings still need the controller's state, but it starts no sign-in.
      expect((yield* signIn("codex_managed_endpoint"))[0]).toBe(false);
      const managed = yield* registry.getInstance(
        ProviderInstanceId.make("codex_managed_endpoint"),
      );
      expect((yield* Effect.flip(managed!.auth!.start("owner"))).detail).toContain("own endpoint");
      expect(yield* signIn("claude_own")).toEqual([true, true]);
      expect(yield* signIn("claude_endpoint")).toEqual([false, false]);
      expect((yield* signIn("claude_proxy"))[0]).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Claude instance probes in the server state dir, not the server cwd", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const claudeId = ProviderInstanceId.make("claude_state_dir");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            // Packaged desktop starts in $HOME, where some claude wrappers refuse to run.
            environment: [{ name: "T3_CLAUDE_REQUIRED_CWD", value: stateDir, sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      expect(yield* claude!.snapshot.refresh).toMatchObject({
        status: "ready",
        version: "2.1.219",
        auth: { status: "authenticated" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("applies the lowest maxEffortLevel across Claude's settings sources", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_source_effort_cap");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              {
                name: "T3_CLAUDE_SETTINGS_SOURCES",
                // The merged `effective` settings read as exempting Opus 5; the flag tier's
                // top-level cap still applies to it.
                value: JSON.stringify([
                  {
                    source: "userSettings",
                    settings: { modelSettings: { "claude-opus-5": { maxEffortLevel: "max" } } },
                  },
                  { source: "flagSettings", settings: { maxEffortLevel: "high" } },
                ]),
                sensitive: false,
              },
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const maxLabel = snapshot.models
        .find((model) => model.slug === "claude-opus-5")
        ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.filter((option) => option.id === "max")
            : [],
        )[0]?.label;
      expect(maxLabel).toBe("Max (capped to High)");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps usage and uncapped efforts when the CLI rejects get_settings", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_settings_unsupported");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "T3_CLAUDE_SETTINGS_UNSUPPORTED", value: "1", sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const effortLabels = snapshot.models.flatMap((model) =>
        (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.map((option) => option.label)
            : [],
        ),
      );
      expect(effortLabels).toContain("Max");
      expect(effortLabels.some((label) => label.includes("capped"))).toBe(false);
      expect(snapshot.auth).toMatchObject({ status: "authenticated", email: "test@example.com" });
      expect(snapshot.usageLimits?.windows[0]?.usedPercent).toBe(100);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes Claude's one-probe fallback to the logged-in organization", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-a" } }),
      );
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");
      let probeCount = 0;
      let successfulProbeCount = 0;
      let failProbe = false;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => {
              probeCount++;
              if (failProbe) return Promise.reject(new Error("initialization failed"));
              successfulProbeCount++;
              return Promise.resolve({
                commands: [
                  {
                    name: successfulProbeCount === 1 ? "last-good" : "recovered",
                    description: "",
                    argumentHint: "",
                  },
                ],
                account: {
                  email:
                    successfulProbeCount === 1 ? "account-a@example.com" : "account-b@example.com",
                  subscriptionType: "pro",
                  tokenSource: "oauth",
                },
              });
            },
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" },
              },
            }),
          }) as ReturnType<typeof ClaudeSdk.query>,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(first.usageLimits?.unavailable).toBeUndefined();
      expect(probeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-b" } }),
      );
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const accountChangedFailure = yield* claude!.snapshot.refresh;

      expect(accountChangedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(accountChangedFailure.checkedAt).not.toBe(first.checkedAt);
      expect(accountChangedFailure.usageLimits).toBeUndefined();
      expect(accountChangedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const failedProbeCount = probeCount;
      expect(failedProbeCount).toBeGreaterThan(1);

      failProbe = false;
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(recovered.usageLimits?.unavailable).toBeUndefined();
      const recoveredProbeCount = probeCount;
      expect(recoveredProbeCount).toBeGreaterThan(failedProbeCount);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const sameAccountFailure = yield* claude!.snapshot.refresh;
      expect(sameAccountFailure).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(sameAccountFailure.usageLimits?.checkedAt).toBe(recovered.usageLimits?.checkedAt);
      expect(sameAccountFailure.usageLimits?.windows).toEqual(recovered.usageLimits?.windows);
      const sameAccountFailureProbeCount = probeCount;
      expect(sameAccountFailureProbeCount).toBeGreaterThan(recoveredProbeCount);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      );
      expect(probeCount).toBeGreaterThan(sameAccountFailureProbeCount);
    }).pipe(Effect.provide(layerTest)),
  );

  const redeemClaudeReset = (claim: { result: string; usageFailsAfterClaim: boolean }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtures = yield* makeTildeProviderFixtures();
      const marker = path.join(fixtures.claudeHomePath, "redeemed");
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"fake-token"}}',
      );
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".claude.json"),
        '{"oauthAccount":{"organizationUuid":"fake-org"}}',
      );
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/api/oauth/usage")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant_a",
                  grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                },
              }),
            );
          }
          if (request.url.endsWith("/reset_rate_limits")) {
            yield* fs.writeFileString(marker, "redeemed").pipe(Effect.orDie);
            return HttpClientResponse.fromWeb(request, Response.json({ result: claim.result }));
          }
          return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
        }),
      );
      const instanceId = ProviderInstanceId.make("claude_reset");
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [ClaudeDriver],
        configMap: {
          [instanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              { name: "T3_CLAUDE_RESET_MARKER", value: marker, sensitive: false },
              ...(claim.usageFailsAfterClaim
                ? [{ name: "T3_CLAUDE_USAGE_FAILS_AFTER_CLAIM", value: "1", sensitive: false }]
                : []),
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      const instance = yield* registry.getInstance(instanceId);
      expect(instance).toBeDefined();
      const before = yield* instance!.snapshot.refresh;
      expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
      expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
      const outcome = yield* instance!.consumeResetCredit!(undefined).pipe(Effect.result);
      return { outcome, after: yield* instance!.snapshot.getSnapshot };
    }).pipe(
      // macOS logins live in the Keychain, where resets are never read.
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    );

  it.live.skipIf(windowsHost)("refreshes Claude usage after redeeming a reset", () =>
    Effect.gen(function* () {
      const { outcome, after } = yield* redeemClaudeReset({
        result: "reset",
        usageFailsAfterClaim: false,
      });
      expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
      expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
    }),
  );

  it.live.skipIf(windowsHost)(
    "reports Claude's answer when a claim changed nothing and the re-probe fails",
    () =>
      Effect.gen(function* () {
        const { outcome } = yield* redeemClaudeReset({
          result: "already_used",
          usageFailsAfterClaim: true,
        });
        expect(outcome).toMatchObject({ _tag: "Success", success: "alreadyRedeemed" });
      }),
  );

  const makeClaudeCacheFixture = Effect.fnUntraced(function* (
    state: "ready" | "signed-out" | "usage-failed",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const recovered = path.join(fixtures.claudeHomePath, "recovered");
    const probeLog = path.join(fixtures.claudeHomePath, "probes.log");
    const instanceId = ProviderInstanceId.make("claude_cache");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [
            { name: "T3_CLAUDE_PROBE_LOG", value: probeLog, sensitive: false },
            ...(state === "ready"
              ? []
              : [
                  {
                    name:
                      state === "signed-out"
                        ? "T3_CLAUDE_LOGIN_MARKER"
                        : "T3_CLAUDE_USAGE_FAILS_UNTIL",
                    value: recovered,
                    sensitive: false,
                  },
                ]),
          ],
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      refresh: instance!.snapshot.refresh,
      recover: fs.writeFileString(recovered, ""),
      probeLog: fs.readFileString(probeLog),
    };
  });

  for (const state of ["signed-out", "usage-failed"] as const) {
    it.effect.skipIf(windowsHost)(
      state === "signed-out"
        ? "shows Claude usage on the first refresh after signing back in"
        : "retries Claude usage on the first refresh after a failed usage read",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeClaudeCacheFixture(state);
          const before = yield* fixture.refresh;
          if (state === "signed-out") {
            expect(before.auth.status).toBe("unauthenticated");
            expect(before.usageLimits).toBeUndefined();
          } else {
            expect(before.auth.status).toBe("authenticated");
            expect(before.usageLimits?.unavailable?.reason).toBe("probeFailed");
          }

          yield* fixture.recover;
          const after = yield* fixture.refresh;
          expect(after.auth.status).toBe("authenticated");
          expect(after.usageLimits?.unavailable).toBeUndefined();
          expect(after.usageLimits?.windows.map((window) => window.id)).toEqual(["five_hour"]);
        }).pipe(Effect.provide(layerTest)),
    );
  }

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(Effect.provide(layerTest)),
  );
});

const DisabledByDefaultConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

it.effect.each([
  { reason: "credential-unavailable", blocked: false, fullAccessOptIn: true },
  { reason: "policy-denied", blocked: true, fullAccessOptIn: true },
  { reason: "invalid-configuration", blocked: false, fullAccessOptIn: "invalid" },
])("keeps the Pi Durable host reason $reason when no driver can start", (scenario) =>
  Effect.gen(function* () {
    const driverKind = ProviderDriverKind.make("piDurable");
    const instanceId = ProviderInstanceId.make("durable-work");
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Pi Durable" },
      configSchema: PiDurableSettings,
      defaultConfig: () => ({}),
      create: () => Effect.die("Unavailable instances must not reach the driver"),
    };
    const { registry, mutator } = yield* makeProviderInstanceRegistry({
      drivers: [driver],
      configMap: {
        [instanceId]: {
          driver: driverKind,
          enabled: true,
          config: {
            fullAccessOptIn: scenario.fullAccessOptIn,
            credential: { provider: SecretProviderId.make("vault"), reference: "missing" },
          },
        },
      },
      blockedReason: () => (scenario.blocked ? "Blocked by organization policy." : undefined),
    });
    if (scenario.reason === "credential-unavailable") yield* mutator.reloadSecrets(instanceId);

    const [unavailable] = yield* registry.listUnavailable;
    expect(unavailable?.managedHost).toEqual({
      phase: "unavailable",
      activeCount: 0,
      parkedCount: 0,
      reason: scenario.reason,
    });
  }).pipe(
    Effect.provideService(SecretResolver.SecretResolver, {
      read: (references) => Effect.succeed(references.map(() => undefined)),
      invalidate: () => Effect.void,
      label: (provider) => Effect.succeed(provider),
    }),
  ),
);

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          invalidated.push(references.map((reference) => reference.reference));
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("does not read the secrets of an instance its config decodes as disabled", () => {
    const fixture = setup({ [secret.reference]: "sk-live" }, DisabledByDefaultConfig);
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.makeGated;
      yield* mutator.reloadSecrets();

      expect(fixture.reads).toEqual([]);
      expect(fixture.invalidated).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect.each([
    { name: "Antigravity apiKey", schema: AntigravitySettings, field: "apiKey" },
    { name: "OpenCode serverPassword", schema: OpenCodeSettings, field: "serverPassword" },
  ])("hands the driver the secret its $name names", ({ schema, field }) => {
    const reference: SecretReference = { ...secret, reference: "op://Private/Provider/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [reference.reference]: "provider-live" },
      schema,
      { enabled: true, [field]: reference },
    );
    return Effect.gen(function* () {
      yield* fixture.make;
      expect(fixture.configs).toEqual([expect.objectContaining({ [field]: "provider-live" })]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });
});

describe("gateway preset capabilities in ProviderInstanceRegistry", () => {
  it.effect(
    "preserves gateway preset capabilities instead of overwriting with direct harness capabilities",
    () =>
      Effect.gen(function* () {
        const presetId = ProviderInstanceId.make("model-gateway-codex-kimi");
        const failedPresetId = ProviderInstanceId.make("model-gateway-claude-glm-failed");
        const presetCapabilities = {
          context: {
            usageReporting: "live" as const,
            manualCompaction: false,
            autoCompaction: { mode: "native" as const },
          },
          usage: {
            tokens: {
              input: true,
              output: true,
              cacheRead: true,
              cacheWrite: false,
              reasoning: false,
            },
            costSource: "none" as const,
          },
        };
        const directCodexDriver = {
          driverKind: ProviderDriverKind.make("codex"),
          metadata: { displayName: "Codex", supportsMultipleInstances: true },
          configSchema: Schema.Struct({ enabled: Schema.Boolean }),
          defaultConfig: () => ({ enabled: true }),
          getStaticCapabilities: () => ({
            context: {
              usageReporting: "live" as const,
              manualCompaction: true,
              autoCompaction: { mode: "native" as const },
            },
            usage: {
              tokens: {
                input: true,
                output: true,
                cacheRead: true,
                cacheWrite: true,
                reasoning: true,
              },
              costSource: "none" as const,
            },
          }),
          create: () => Effect.die("Direct Codex should not be created in this test."),
        } as unknown as AnyProviderDriver<never>;

        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [directCodexDriver],
          configMap: {
            [presetId]: {
              driver: ProviderDriverKind.make("modelGateway"),
              displayName: "Codex · Kimi",
              enabled: true,
              config: { version: 1, harness: "codex", preset: "kimi" },
            },
            [failedPresetId]: {
              driver: ProviderDriverKind.make("modelGateway"),
              displayName: "Claude · GLM",
              enabled: true,
              config: { version: 1, harness: "claudeAgent", preset: "glm" },
            },
          },
          buildGateway: (id, entry) =>
            id === failedPresetId
              ? Effect.fail({
                  _tag: "ProviderAdapterDriverCreateError",
                  driver: ProviderDriverKind.make(entry.config.harness),
                  instanceId: id,
                  detail: "Fixture gateway load failure.",
                } as never)
              : Effect.succeed({
                  instanceId: id,
                  driverKind: ProviderDriverKind.make(entry.config.harness),
                  continuationIdentity: {
                    driverKind: ProviderDriverKind.make(entry.config.harness),
                    instanceId: id,
                  },
                  displayName: entry.displayName,
                  enabled: entry.enabled,
                  snapshot: {
                    resolveMaintenance: () =>
                      Effect.succeed({
                        provider: ProviderDriverKind.make(entry.config.harness),
                        packageName: null,
                        update: null,
                        latestVersion: null,
                      }),
                    getSnapshot: Effect.succeed({
                      instanceId: id,
                      driver: ProviderDriverKind.make(entry.config.harness),
                      displayName: entry.displayName,
                      enabled: entry.enabled,
                      installed: true,
                      version: "0.171.0-alpha.13",
                      status: "ready" as const,
                      auth: { status: "unknown" as const },
                      checkedAt: "2026-11-23T00:00:00.000Z",
                      models: [],
                      capabilities: presetCapabilities,
                    }),
                    refresh: Effect.die("unused"),
                    streamChanges: Effect.die("unused") as never,
                    applyUsageLimits: () => Effect.void,
                  },
                  orchestrationAdapter: {} as never,
                  textGeneration: {} as never,
                } as unknown as ProviderInstance),
        }).pipe(
          Effect.provideService(SecretResolver.SecretResolver, {
            read: () => Effect.succeed([]),
            invalidate: () => Effect.void,
            label: () => Effect.succeed("fixture"),
          }),
        );

        const live = yield* registry.getInstance(presetId);
        expect(live).toBeDefined();
        const liveSnapshot = yield* live!.snapshot.getSnapshot;
        expect(liveSnapshot.capabilities).toEqual(presetCapabilities);

        const [unavailable] = yield* registry.listUnavailable;
        expect(unavailable?.instanceId).toBe(failedPresetId);
        expect(unavailable?.capabilities?.context?.manualCompaction).toBe(false);
        expect(unavailable?.capabilities?.usage).toEqual({
          tokens: {
            input: true,
            output: true,
            cacheRead: true,
            cacheWrite: true,
            reasoning: false,
          },
          costSource: "none",
        });
      }),
  );
});

it.effect(
  "qualifies Claude context policy only for verified first-party or custom routes produced by the snapshot producer",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const version = "2.1.321";
      const firstPartyRow = {
        cliVersion: version,
        endpoint: CLAUDE_FIRST_PARTY_ENDPOINT,
        reserveTokens: 33_000,
        models: new Map([["claude-sonnet-4-6", new Set([200_000])]]),
      };
      const verified = [firstPartyRow];
      const customEndpoint = "https://proxy.example.test";
      const customRow = {
        cliVersion: version,
        endpoint: customEndpoint,
        reserveTokens: 33_000,
        models: new Map([["claude-sonnet-4-6", new Set([200_000])]]),
      };
      const customVerified = [customRow];
      const pathScopedEndpoint = "https://proxy.example.test/anthropic";
      const pathScopedVerified = [{ ...customRow, endpoint: pathScopedEndpoint }];
      const encoder = new TextEncoder();
      const versionSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode(`${version}\n`)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      );
      const stampIdentity = withInstanceIdentity({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        accentColor: undefined,
        continuationGroupKey: "claude:test",
      });

      const produceSnapshot = (input: {
        readonly settings?: Partial<ClaudeSettings>;
        readonly homeSettingsJson?: Record<string, unknown>;
        readonly env?: NodeJS.ProcessEnv;
        readonly capabilities: Partial<ClaudeCapabilitiesProbe>;
      }) =>
        Effect.gen(function* () {
          const homeDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-route-home-",
          });
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-route-state-",
          });
          if (input.homeSettingsJson !== undefined) {
            yield* fileSystem.writeFileString(
              path.join(homeDir, "settings.json"),
              JSON.stringify(input.homeSettingsJson),
            );
          }
          const config = {
            ...decodeClaudeSettings({}),
            homePath: homeDir,
            ...input.settings,
          } satisfies ClaudeSettings;
          const processEnv: NodeJS.ProcessEnv = { HOME: homeDir, ...input.env };
          const capabilities: ClaudeCapabilitiesProbe = {
            email: undefined,
            subscriptionType: undefined,
            tokenSource: undefined,
            apiKeySource: undefined,
            apiProvider: undefined,
            slashCommands: [],
            ...input.capabilities,
          };
          const draft = yield* checkClaudeProviderStatus(
            config,
            () => Effect.succeed(capabilities),
            processEnv,
            stateDir,
          ).pipe(
            Effect.provide(versionSpawner),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, processEnv),
          );
          const launchSettings = yield* readClaudeLaunchArgSettings({
            settings: config,
            cwd: stateDir,
            fileSystem,
            path,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.orElseSucceed(() => undefined),
          );
          const endpointStatus = yield* readClaudeEndpointStatus(
            config,
            processEnv,
            undefined,
            launchSettings?.env?.ANTHROPIC_BASE_URL,
            stateDir,
          ).pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, processEnv),
          );
          return stampIdentity({ ...draft, endpointStatus });
        });

      const directSubscription = yield* produceSnapshot({
        capabilities: {
          apiProvider: "firstParty",
          subscriptionType: "max",
          tokenSource: "oauth",
        },
      });
      expect(qualifyClaudeContextPolicy(directSubscription, verified)).toBeDefined();
      expect(qualifyClaudeContextPolicy(directSubscription)).toBeUndefined();

      for (const normalizedFirstPartyUrl of [
        "https://api.anthropic.com",
        "https://API.ANTHROPIC.COM:443/",
      ]) {
        const instanceApiKey = yield* produceSnapshot({
          settings: {
            endpointUrl: normalizedFirstPartyUrl,
            endpointCredentialKind: "apiKey",
            endpointCredential: Redacted.make("fake-instance-api-key"),
          },
          capabilities: {
            isolatesHomeAccount: true,
            apiProvider: "firstParty",
          },
        });
        expect(qualifyClaudeContextPolicy(instanceApiKey, verified)).toBeDefined();
      }

      // First-party route preserves base a86ff9b0e0 normalization (extra trailing slash and empty
      // query delimiter still match the first-party row; strict request-equivalent normalization
      // applies to custom routes only).
      for (const legacyFirstPartyUrl of [
        "https://api.anthropic.com//",
        "https://api.anthropic.com?",
      ]) {
        const legacyFirstPartySnapshot = yield* produceSnapshot({
          homeSettingsJson: {
            env: { ANTHROPIC_BASE_URL: legacyFirstPartyUrl },
          },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        });
        expect(
          qualifyClaudeContextPolicy(legacyFirstPartySnapshot, verified),
          legacyFirstPartyUrl,
        ).toBeDefined();
      }

      const rejectedCases: ReadonlyArray<{
        readonly name: string;
        readonly settings?: Partial<ClaudeSettings>;
        readonly homeSettingsJson?: Record<string, unknown>;
        readonly env?: NodeJS.ProcessEnv;
        readonly capabilities: Partial<ClaudeCapabilitiesProbe>;
        readonly expectAuthTypeNot?: string;
      }> = [
        {
          name: "non-default port in --settings launch arg",
          settings: {
            launchArgs: `--settings '{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com:8443"}}'`,
          },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "non-default path in home settings.json",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1" } },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "non-default scheme in process env",
          env: { ANTHROPIC_BASE_URL: "http://api.anthropic.com" },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "non-default port in endpointUrl",
          settings: {
            endpointUrl: "https://api.anthropic.com:8443",
            endpointCredentialKind: "apiKey",
            endpointCredential: Redacted.make("fake-key"),
          },
          capabilities: { isolatesHomeAccount: true, apiProvider: "firstParty" },
        },
        {
          name: "non-default path in endpointUrl",
          settings: {
            endpointUrl: "https://api.anthropic.com/proxy",
            endpointCredentialKind: "apiKey",
            endpointCredential: Redacted.make("fake-key"),
          },
          capabilities: { isolatesHomeAccount: true, apiProvider: "firstParty" },
        },
        {
          name: "non-default scheme in endpointUrl",
          settings: {
            endpointUrl: "http://api.anthropic.com",
            endpointCredentialKind: "apiKey",
            endpointCredential: Redacted.make("fake-key"),
          },
          capabilities: { isolatesHomeAccount: true, apiProvider: "firstParty" },
        },
        {
          name: "non-Anthropic hostname in home settings.json",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://example.invalid" } },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "unreadable --settings launch arg",
          settings: { launchArgs: "--settings missing.json" },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "Bedrock as production probe reports it",
          capabilities: {
            apiProvider: "bedrock",
            tokenSource: "none",
            apiKeySource: "none",
          },
        },
        {
          name: "Vertex as production probe reports it",
          capabilities: {
            apiProvider: "vertex",
            tokenSource: "none",
            apiKeySource: "none",
          },
          expectAuthTypeNot: "vertex",
        },
        {
          name: "Vertex with leftover subscription fields",
          capabilities: {
            apiProvider: "vertex",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
          expectAuthTypeNot: "vertex",
        },
        {
          name: "Foundry as production probe reports it",
          capabilities: {
            apiProvider: "foundry",
            tokenSource: "none",
            apiKeySource: "none",
          },
          expectAuthTypeNot: "foundry",
        },
        {
          name: "missing apiProvider without positive first-party proof",
          capabilities: {
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "CLAUDE_CODE_USE_VERTEX in env despite firstParty probe",
          env: { CLAUDE_CODE_USE_VERTEX: "1" },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "CLAUDE_CODE_USE_FOUNDRY in --settings despite firstParty probe",
          settings: {
            launchArgs: `--settings '{"env":{"CLAUDE_CODE_USE_FOUNDRY":"1"}}'`,
          },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "Gateway apiProvider",
          capabilities: {
            apiProvider: "gateway",
            tokenSource: "none",
            apiKeySource: "none",
          },
        },
        {
          name: "Anthropic AWS apiProvider",
          capabilities: {
            apiProvider: "anthropicAws",
            tokenSource: "none",
            apiKeySource: "none",
          },
        },
        {
          name: "Anthropic Google Cloud apiProvider",
          capabilities: {
            apiProvider: "anthropicGoogleCloud",
            tokenSource: "none",
            apiKeySource: "none",
          },
        },
        {
          name: "Mantle apiProvider",
          capabilities: {
            apiProvider: "mantle",
            tokenSource: "none",
            apiKeySource: "none",
          },
        },
        {
          name: "CLAUDE_CODE_USE_GATEWAY in --settings despite firstParty probe",
          settings: {
            launchArgs: `--settings '{"env":{"CLAUDE_CODE_USE_GATEWAY":"1"}}'`,
          },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "CLAUDE_CODE_USE_ANTHROPIC_AWS in env despite firstParty probe",
          env: { CLAUDE_CODE_USE_ANTHROPIC_AWS: "1" },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD in env despite firstParty probe",
          env: { CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1" },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
        {
          name: "CLAUDE_CODE_USE_MANTLE in --settings despite firstParty probe",
          settings: {
            launchArgs: `--settings '{"env":{"CLAUDE_CODE_USE_MANTLE":"1"}}'`,
          },
          capabilities: {
            apiProvider: "firstParty",
            subscriptionType: "max",
            tokenSource: "oauth",
          },
        },
      ];

      for (const testCase of rejectedCases) {
        const snapshot = yield* produceSnapshot(testCase);
        if (testCase.expectAuthTypeNot !== undefined) {
          expect(snapshot.auth.type).not.toBe(testCase.expectAuthTypeNot);
        }
        expect(qualifyClaudeContextPolicy(snapshot, verified), testCase.name).toBeUndefined();
      }

      // Custom endpoint qualification: requires exact normalized endpoint, matching CLI version,
      // no cloud-backend selector, and positive apiProvider: "firstParty".
      const proxyHomeSnapshot = yield* produceSnapshot({
        homeSettingsJson: {
          apiKeyHelper: "/bin/true",
          env: { ANTHROPIC_BASE_URL: customEndpoint },
        },
        capabilities: {
          apiProvider: "firstParty",
          tokenSource: "none",
          apiKeySource: "apiKeyHelper",
        },
      });
      expect(qualifyClaudeContextPolicy(proxyHomeSnapshot)).toBeUndefined();
      expect(qualifyClaudeContextPolicy(proxyHomeSnapshot, verified)).toBeUndefined();
      expect(qualifyClaudeContextPolicy(directSubscription, customVerified)).toBeUndefined();
      expect(qualifyClaudeContextPolicy(proxyHomeSnapshot, customVerified)).toMatchObject({
        cliVersion: version,
        endpoint: customEndpoint,
        reserveTokens: 33_000,
        route: {
          normalizedEndpoint: customEndpoint,
          apiProvider: "firstParty",
          usesCloudBackendEnv: false,
        },
      });

      const proxyNormalizedSnapshot = yield* produceSnapshot({
        homeSettingsJson: {
          apiKeyHelper: "/bin/true",
          env: { ANTHROPIC_BASE_URL: "https://PROXY.EXAMPLE.TEST:443/" },
        },
        capabilities: {
          apiProvider: "firstParty",
          tokenSource: "none",
          apiKeySource: "apiKeyHelper",
        },
      });
      expect(qualifyClaudeContextPolicy(proxyNormalizedSnapshot, customVerified)?.endpoint).toBe(
        customEndpoint,
      );

      const proxyInstanceEndpointSnapshot = yield* produceSnapshot({
        settings: {
          endpointUrl: "https://PROXY.EXAMPLE.TEST:443/",
          endpointCredentialKind: "apiKey",
          endpointCredential: Redacted.make("fake-proxy-key"),
        },
        capabilities: { isolatesHomeAccount: true, apiProvider: "firstParty" },
      });
      expect(
        qualifyClaudeContextPolicy(proxyInstanceEndpointSnapshot, customVerified)?.endpoint,
      ).toBe(customEndpoint);

      // Combined table resolves each snapshot strictly to its own endpoint row.
      const combinedVerified = [
        { ...firstPartyRow, reserveTokens: 33_000 },
        { ...customRow, reserveTokens: 40_000 },
      ];
      expect(qualifyClaudeContextPolicy(directSubscription, combinedVerified)).toMatchObject({
        endpoint: CLAUDE_FIRST_PARTY_ENDPOINT,
        reserveTokens: 33_000,
      });
      expect(qualifyClaudeContextPolicy(proxyHomeSnapshot, combinedVerified)).toMatchObject({
        endpoint: customEndpoint,
        reserveTokens: 40_000,
      });

      // Stale CLI version lapses qualification on a custom endpoint.
      expect(
        qualifyClaudeContextPolicy({ ...proxyHomeSnapshot, version: "2.1.322" }, customVerified),
      ).toBeUndefined();

      // Path-scoped custom endpoint matches exact normalized path only.
      const pathScopedMatch = yield* produceSnapshot({
        homeSettingsJson: {
          apiKeyHelper: "/bin/true",
          env: { ANTHROPIC_BASE_URL: "https://PROXY.EXAMPLE.TEST:443/anthropic/" },
        },
        capabilities: { apiProvider: "firstParty", tokenSource: "none" },
      });
      expect(qualifyClaudeContextPolicy(pathScopedMatch, pathScopedVerified)?.endpoint).toBe(
        pathScopedEndpoint,
      );
      expect(qualifyClaudeContextPolicy(proxyHomeSnapshot, pathScopedVerified)).toBeUndefined();
      const pathScopedSubpath = yield* produceSnapshot({
        homeSettingsJson: {
          apiKeyHelper: "/bin/true",
          env: { ANTHROPIC_BASE_URL: "https://proxy.example.test/anthropic/v1" },
        },
        capabilities: { apiProvider: "firstParty", tokenSource: "none" },
      });
      expect(qualifyClaudeContextPolicy(pathScopedSubpath, pathScopedVerified)).toBeUndefined();
      for (const nonEquivalentPathBase of [
        "https://proxy.example.test/anthropic//",
        "https://proxy.example.test/anthropic?",
        "https://proxy.example.test/anthropic#",
        "https://proxy.example.test/anthropic\\",
      ]) {
        const snapshot = yield* produceSnapshot({
          homeSettingsJson: {
            apiKeyHelper: "/bin/true",
            env: { ANTHROPIC_BASE_URL: nonEquivalentPathBase },
          },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        });
        expect(
          qualifyClaudeContextPolicy(snapshot, pathScopedVerified),
          nonEquivalentPathBase,
        ).toBeUndefined();
      }

      const customRejectedCases: ReadonlyArray<{
        readonly name: string;
        readonly settings?: Partial<ClaudeSettings>;
        readonly homeSettingsJson?: Record<string, unknown>;
        readonly env?: NodeJS.ProcessEnv;
        readonly capabilities: Partial<ClaudeCapabilitiesProbe>;
      }> = [
        {
          name: "custom endpoint double trailing slash",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test//" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint empty query delimiter",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test?" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint empty fragment delimiter",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test#" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint trailing backslash",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test\\" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint prefix/subpath mismatch",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test/v1" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint subdomain mismatch",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://sub.proxy.example.test" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint scheme mismatch",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "http://proxy.example.test" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint port mismatch",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test:8443" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint with query string",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: "https://proxy.example.test?foo=bar" } },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint missing apiProvider",
          homeSettingsJson: {
            apiKeyHelper: "/bin/true",
            env: { ANTHROPIC_BASE_URL: customEndpoint },
          },
          capabilities: { tokenSource: "none", apiKeySource: "apiKeyHelper" },
        },
        {
          name: "custom endpoint with gateway apiProvider",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          capabilities: { apiProvider: "gateway", tokenSource: "none" },
        },
        {
          name: "custom endpoint with bedrock apiProvider",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          capabilities: { apiProvider: "bedrock", tokenSource: "none" },
        },
        {
          name: "custom endpoint with vertex apiProvider",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          capabilities: { apiProvider: "vertex", tokenSource: "none" },
        },
        {
          name: "custom endpoint with foundry apiProvider",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          capabilities: { apiProvider: "foundry", tokenSource: "none" },
        },
        {
          name: "custom endpoint with CLAUDE_CODE_USE_BEDROCK selector",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          env: { CLAUDE_CODE_USE_BEDROCK: "1" },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
        {
          name: "custom endpoint with CLAUDE_CODE_USE_GATEWAY selector",
          homeSettingsJson: { env: { ANTHROPIC_BASE_URL: customEndpoint } },
          settings: {
            launchArgs: `--settings '{"env":{"CLAUDE_CODE_USE_GATEWAY":"1"}}'`,
          },
          capabilities: { apiProvider: "firstParty", tokenSource: "none" },
        },
      ];

      for (const testCase of customRejectedCases) {
        const snapshot = yield* produceSnapshot(testCase);
        expect(qualifyClaudeContextPolicy(snapshot, customVerified), testCase.name).toBeUndefined();
      }

      // Nested working directory: repo-root .claude/settings.local.json must outrank lower-precedence
      // leaf .claude/settings.json and home settings.json in the snapshot producer, matching turn-time resolution.
      if (!(yield* HostProcess.isWindows)) {
        const nestedBase = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-nested-route-",
        });
        const nestedHome = path.join(nestedBase, "home");
        const repoRoot = path.join(nestedBase, "repo");
        const leafCwd = path.join(repoRoot, "packages", "leaf");
        yield* fileSystem.makeDirectory(nestedHome, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(repoRoot, ".claude"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(leafCwd, ".claude"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(nestedHome, "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } }),
        );
        yield* fileSystem.writeFileString(
          path.join(leafCwd, ".claude", "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } }),
        );
        yield* fileSystem.writeFileString(
          path.join(repoRoot, ".claude", "settings.local.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com:8443" } }),
        );

        const nestedConfig: ClaudeSettings = {
          ...decodeClaudeSettings({}),
          homePath: nestedHome,
        };
        const nestedEnv: NodeJS.ProcessEnv = { HOME: nestedHome };
        const firstPartyCapabilities: ClaudeCapabilitiesProbe = {
          email: undefined,
          subscriptionType: "max",
          tokenSource: "oauth",
          apiKeySource: undefined,
          apiProvider: "firstParty",
          slashCommands: [],
        };
        const leafDraft = yield* checkClaudeProviderStatus(
          nestedConfig,
          () => Effect.succeed(firstPartyCapabilities),
          nestedEnv,
          leafCwd,
        ).pipe(
          Effect.provide(versionSpawner),
          Effect.provideService(HostProcess.HomeDirectory, nestedHome),
          Effect.provideService(HostProcess.Environment, nestedEnv),
        );
        const leafSnapshot = stampIdentity(leafDraft);
        expect(leafDraft.contextPolicyRoute?.normalizedEndpoint).toBe(
          "https://api.anthropic.com:8443",
        );
        expect(qualifyClaudeContextPolicy(leafSnapshot, verified)).toBeUndefined();

        // Reverse precedence: default URL in repo-root .claude/settings.local.json beats :8443 in leaf project settings.
        yield* fileSystem.writeFileString(
          path.join(leafCwd, ".claude", "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com:8443" } }),
        );
        yield* fileSystem.writeFileString(
          path.join(repoRoot, ".claude", "settings.local.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } }),
        );
        const leafDefaultDraft = yield* checkClaudeProviderStatus(
          nestedConfig,
          () => Effect.succeed(firstPartyCapabilities),
          nestedEnv,
          leafCwd,
        ).pipe(
          Effect.provide(versionSpawner),
          Effect.provideService(HostProcess.HomeDirectory, nestedHome),
          Effect.provideService(HostProcess.Environment, nestedEnv),
        );
        const leafDefaultSnapshot = stampIdentity(leafDefaultDraft);
        expect(leafDefaultDraft.contextPolicyRoute?.normalizedEndpoint).toBe(
          "https://api.anthropic.com",
        );
        expect(leafDefaultDraft.contextPolicyRoute?.cwd).toBe(leafCwd);
        expect(qualifyClaudeContextPolicy(leafDefaultSnapshot, verified)?.route).toEqual({
          normalizedEndpoint: "https://api.anthropic.com",
          apiProvider: "firstParty",
          usesCloudBackendEnv: false,
          cwd: leafCwd,
        });
      }

      // Conflicting remote and local managed settings: snapshot and turn must use the same
      // effective managed-source resolver (SDK ordering: remote > MDM > local, plus
      // managedSourcesBehavior first-wins vs merge).
      const managedBase = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-managed-route-",
      });
      const managedConfigDir = path.join(managedBase, "home");
      const programFiles = path.join(managedBase, "ProgramFiles");
      const managedCwd = path.join(managedBase, "workspace");
      yield* fileSystem.makeDirectory(managedConfigDir, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(programFiles, "ClaudeCode"), { recursive: true });
      yield* fileSystem.makeDirectory(managedCwd, { recursive: true });
      const remoteManaged = { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com:8443" } };
      const localManaged = { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } };
      yield* fileSystem.writeFileString(
        path.join(managedConfigDir, "remote-settings.json"),
        JSON.stringify(remoteManaged),
      );
      yield* fileSystem.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        JSON.stringify(localManaged),
      );

      const managedConfig = decodeClaudeSettings({ homePath: managedConfigDir });
      const managedEnv = { ProgramFiles: programFiles };
      const winServices = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.HomeDirectory, managedConfigDir),
        Layer.succeed(HostProcess.Environment, managedEnv),
      );
      const managedFirstPartyCapabilities: ClaudeCapabilitiesProbe = {
        email: undefined,
        subscriptionType: "max",
        tokenSource: "oauth",
        apiKeySource: undefined,
        apiProvider: "firstParty",
        slashCommands: [],
      };
      const snapshotManagedDraft = yield* checkClaudeProviderStatus(
        managedConfig,
        () => Effect.succeed(managedFirstPartyCapabilities),
        managedEnv,
        managedCwd,
      ).pipe(Effect.provide(Layer.mergeAll(versionSpawner, winServices)));
      const snapshotManagedRoute = snapshotManagedDraft.contextPolicyRoute;
      const sdkEffective = yield* Effect.promise(() =>
        ClaudeSdk.resolveSettings({
          cwd: managedCwd,
          settingSources: [],
          serverManagedSettings: remoteManaged,
        }),
      );
      const turnManagedRoute = yield* readClaudeContextPolicyRoute({
        config: managedConfig,
        environment: managedEnv,
        cwd: managedCwd,
        launchSettings: undefined,
        providerFlagSettings: undefined,
        managedEnv: sdkEffective.effective.env,
      }).pipe(Effect.provide(winServices));

      expect(snapshotManagedRoute?.normalizedEndpoint).toBe("https://api.anthropic.com:8443");
      expect(turnManagedRoute.normalizedEndpoint).toBe("https://api.anthropic.com:8443");
      expect(
        qualifyClaudeContextPolicy(stampIdentity(snapshotManagedDraft), verified),
      ).toBeUndefined();
      expect(
        isClaudeContextPolicyRouteQualified({
          route: turnManagedRoute,
          expectedEndpoint: CLAUDE_FIRST_PARTY_ENDPOINT,
        }),
      ).toBe(false);

      // Verify managedSourcesBehavior ("first-wins" vs "merge") travels intact to the SDK
      // resolver and governs snapshot and turn identically when remote and local conflict.
      const observedServerManaged: Array<ClaudeSdk.Settings | undefined> = [];
      const localConflictEnv = {
        ANTHROPIC_BASE_URL: "https://api.anthropic.com:8443",
        CLAUDE_CODE_USE_BEDROCK: "1",
      };
      const resolveSpy = vi
        .spyOn(ClaudeSdk, "resolveSettings")
        .mockImplementation(async (options) => {
          observedServerManaged.push(options?.serverManagedSettings);
          const remote = options?.serverManagedSettings;
          const behavior = remote?.managedSourcesBehavior ?? "first-wins";
          const effectiveEnv =
            behavior === "merge"
              ? { ...localConflictEnv, ...remote?.env }
              : remote && Object.keys(remote).length > 0
                ? remote.env
                : localConflictEnv;
          return {
            effective: effectiveEnv === undefined ? {} : { env: effectiveEnv },
            provenance: {},
            sources: [],
          };
        });
      try {
        yield* fileSystem.writeFileString(
          path.join(managedConfigDir, "remote-settings.json"),
          JSON.stringify({
            managedSourcesBehavior: "first-wins",
            env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
          }),
        );
        const firstWinsRoute = yield* readClaudeContextPolicyRoute({
          config: managedConfig,
          environment: managedEnv,
          cwd: managedCwd,
          apiProvider: "firstParty",
        }).pipe(Effect.provide(winServices));
        expect(firstWinsRoute.normalizedEndpoint).toBe("https://api.anthropic.com");
        expect(firstWinsRoute.usesCloudBackendEnv).toBe(false);

        yield* fileSystem.writeFileString(
          path.join(managedConfigDir, "remote-settings.json"),
          JSON.stringify({
            managedSourcesBehavior: "merge",
            env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
          }),
        );
        const mergeRoute = yield* readClaudeContextPolicyRoute({
          config: managedConfig,
          environment: managedEnv,
          cwd: managedCwd,
          apiProvider: "firstParty",
        }).pipe(Effect.provide(winServices));
        expect(mergeRoute.normalizedEndpoint).toBe("https://api.anthropic.com");
        expect(mergeRoute.usesCloudBackendEnv).toBe(true);
        expect(observedServerManaged.map((entry) => entry?.managedSourcesBehavior)).toEqual([
          "first-wins",
          "merge",
        ]);
      } finally {
        resolveSpy.mockRestore();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
