import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  MODEL_GATEWAY_DRIVER,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type GatewayPresetEntry,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Claude from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Codex from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import { CODEX_ENDPOINT_CREDENTIAL_VARIABLE } from "../provider/providerProcessEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as GatewayProviderInstance from "./gatewayProviderInstance.ts";
import * as ModelGateway from "./ModelGateway.ts";

const instanceId = ProviderInstanceId.make("model-gateway-test");
const preset = {
  driver: "modelGateway",
  displayName: "Fixture GLM",
  enabled: true,
  config: { version: 1, harness: "codex", preset: "glm" },
} satisfies GatewayPresetEntry;
const sessionInput = {
  threadId: ThreadId.make("fixture-thread"),
  providerSessionId: ProviderSessionId.make("fixture-session"),
  modelSelection: { instanceId, model: "glm-5.3" },
  runtimePolicy: { cwd: null, runtimeMode: "approval-required", interactionMode: "default" },
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

const versionProbe = (version: () => string) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command) || command.args.join(" ") !== "--version") {
        return Effect.die("The probe may only run the disposable version fixture.");
      }
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(version())),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

it.live("starts Codex with a scoped grant, a fixed local catalog, and a stable native home", () =>
  Effect.gen(function* () {
    const key = SecureRandom.uuidV4Unsafe();
    const inherited = SecureRandom.uuidV4Unsafe();
    let currentVersion = "codex-cli 0.170.0";
    let previousGrant: Redacted.Redacted<string> | undefined;
    const launches: {
      readonly ownedEndpoint: boolean;
      readonly grantIsDistinct: boolean;
      readonly credentialInjected: boolean;
      readonly inheritedRemoved: boolean;
      readonly persistentHome: string;
      readonly discoveryOff: boolean;
    }[] = [];
    const processBoundary = Layer.mock(Codex.CodexAppServerClientFactory, {
      open: (input) =>
        Effect.gen(function* () {
          const gateway = yield* Effect.serviceOption(ModelGateway.ModelGateway);
          const grant = input.settings.endpointCredential;
          const value = grant === undefined ? undefined : Redacted.value(grant);
          launches.push({
            ownedEndpoint:
              gateway._tag === "Some" &&
              input.settings.endpointUrl === `http://127.0.0.1:${gateway.value.boundPort()}/v1`,
            grantIsDistinct:
              value !== undefined &&
              value !== key &&
              (previousGrant === undefined || value !== Redacted.value(previousGrant)),
            credentialInjected:
              value !== undefined &&
              input.environment[CODEX_ENDPOINT_CREDENTIAL_VARIABLE] === value,
            inheritedRemoved: input.environment.OPENAI_API_KEY === undefined,
            persistentHome: input.settings.homePath,
            discoveryOff: input.settings.launchArgs.includes(
              "features.api_key_model_discovery=false",
            ),
          });
          previousGrant = grant;
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: ProviderDriverKind.make("codex"),
            providerSessionId: input.providerSessionId,
          });
        }),
    });
    yield* Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const gateway = yield* ModelGateway.ModelGateway;
      const instance = yield* GatewayProviderInstance.create(instanceId, preset);
      const { openSession } = instance.orchestrationAdapter;
      expect((yield* instance.snapshot.getSnapshot).gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: false,
        readiness: "unavailable",
        reason: "missing-key",
      });
      yield* store.set("model-gateway-glm", new TextEncoder().encode(key));
      expect((yield* instance.snapshot.refresh).gatewayStatus).toMatchObject({
        keyConfigured: true,
        readiness: "unavailable",
        reason: "unsupported-version",
      });
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeUndefined();
      expect(launches).toHaveLength(0);

      currentVersion = "codex-cli 0.171.0-alpha.13";
      const ready = yield* instance.snapshot.refresh;
      expect(ready.models.map((model) => model.slug)).toEqual(["glm-5.3", "glm-5.3-flash"]);
      expect(ready.status).toBe("ready");
      expect(ready.gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: true,
        readiness: "ready",
      });
      expect(gateway.boundPort()).toBeUndefined();
      yield* Effect.scoped(
        openSession({
          ...sessionInput,
          modelSelection: { instanceId, model: "gpt-6-astra" },
        }),
      ).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeUndefined();

      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeTypeOf("number");
      expect(launches).toHaveLength(2);
      expect(launches).toMatchObject([
        {
          ownedEndpoint: true,
          grantIsDistinct: true,
          inheritedRemoved: true,
          credentialInjected: true,
          discoveryOff: true,
        },
        {
          ownedEndpoint: true,
          grantIsDistinct: true,
          inheritedRemoved: true,
          credentialInjected: true,
          discoveryOff: true,
        },
      ]);
      const nativeHome = launches[0]?.persistentHome;
      if (nativeHome === undefined) throw new Error("Expected the Codex home.");
      expect(nativeHome).toBe(launches[1]?.persistentHome);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const catalog = decodeCatalog(
        yield* fs.readFileString(path.join(nativeHome, "model-catalog.json")),
      );
      expect(catalog).toMatchObject({
        models: [
          {
            slug: "glm-5.3",
            model_messages: { instructions_template: expect.stringMatching(/coding assistant/) },
          },
          {
            slug: "glm-5.3-flash",
            model_messages: { instructions_template: expect.stringMatching(/coding assistant/) },
          },
        ],
      });
      const unavailable = yield* Effect.forkChild(
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.gatewayStatus?.readiness === "unavailable"),
          Stream.runHead,
        ),
        { startImmediately: true },
      );
      const credentials = yield* GatewayCredentials.GatewayCredentials;
      yield* credentials.update(
        { operation: "clearVendorKey", vendor: "glm" },
        gateway.revokeRoutes(["glm-5.3", "glm-5.3-flash"]),
      );
      const afterClear = Option.getOrThrow(yield* Fiber.join(unavailable));
      expect(afterClear.gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: false,
        readiness: "unavailable",
        reason: "missing-key",
      });
      expect(afterClear.models.map((model) => model.slug)).toEqual(
        ready.models.map((model) => model.slug),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          processBoundary,
          versionProbe(() => currentVersion),
          ModelGateway.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          PortScanner.layerTest,
          Layer.mock(Claude.ClaudeAgentSdkQueryRunner)({}),
          Layer.mock(CodexInstallation.CodexInstallation)({
            managedDirectory: "/fixture/managed",
            resolveManaged: () =>
              Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "resolve",
                  detail: "No fixture managed installation.",
                }),
              ),
          }),
          GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
          ServerSettingsService.layerTest({
            providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
          }),
          Layer.succeed(SpawnExecutableResolution, () => "/fixture/codex"),
          Layer.succeed(HostProcess.Environment, { OPENAI_API_KEY: inherited }),
        ).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-launch-" }),
          ),
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }),
);

it.live("overrides Claude's protocol switches only for the gateway preset", () =>
  Effect.gen(function* () {
    const presetEntry: GatewayPresetEntry = {
      ...preset,
      config: { ...preset.config, harness: "claudeAgent" },
    };
    const hostSwitches = {
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "0",
      CLAUDE_CODE_DISABLE_THINKING: "0",
    };
    const expectedPresetSwitches = {
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      CLAUDE_CODE_DISABLE_THINKING: "1",
    };
    const launches: {
      readonly env: NodeJS.ProcessEnv | undefined;
      readonly flags: Readonly<Record<string, string>> | undefined;
    }[] = [];
    const queryRunner = Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {
      allocateSessionId: Effect.sync(() => SecureRandom.uuidV4Unsafe()),
      assertComplete: Effect.void,
      open: ({ options }) =>
        Effect.sync(() => {
          launches.push({
            env: options.env,
            flags: typeof options.settings === "object" ? options.settings.env : undefined,
          });
        }).pipe(
          Effect.andThen(
            new Claude.ClaudeAgentSdkQueryRunnerError({
              method: "open",
              cause: "Fixture boundary.",
            }),
          ),
        ),
    });
    let currentVersion = "2.1.329 (Claude Code)";
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const gateway = yield* ModelGateway.ModelGateway;
      yield* store.set("model-gateway-glm", new TextEncoder().encode(SecureRandom.uuidV4Unsafe()));
      const instance = yield* GatewayProviderInstance.create(instanceId, presetEntry);
      expect((yield* instance.snapshot.getSnapshot).gatewayStatus).toMatchObject({
        readiness: "unavailable",
        reason: "unsupported-version",
      });
      expect(gateway.boundPort()).toBeUndefined();
      currentVersion = "2.1.330 (Claude Code)";
      expect((yield* instance.snapshot.refresh).gatewayStatus?.readiness).toBe("ready");

      const ordinaryId = ProviderInstanceId.make("claude-fixture");
      const ordinary = yield* Claude.createClaudeAdapterV2(
        {
          instanceId: ordinaryId,
          displayName: "Fixture Claude",
          enabled: true,
          environment: [],
          config: decodeClaudeSettings({ homePath: path.join(config.baseDir, "ordinary-claude") }),
        },
        {},
      );
      const runtimePolicy = { ...sessionInput.runtimePolicy, cwd: config.baseDir };
      const title = "Fixture turn";
      for (const { adapter, modelSelection } of [
        { adapter: instance.orchestrationAdapter, modelSelection: sessionInput.modelSelection },
        {
          adapter: ordinary,
          modelSelection: { instanceId: ordinaryId, model: "claude-sonnet-4-6" },
        },
      ]) {
        const input = { ...sessionInput, runtimePolicy, modelSelection };
        const session = yield* adapter.openSession(input);
        const providerThread = yield* session.ensureThread({ ...input, title });
        const now = yield* DateTime.now;
        yield* session
          .startTurn({
            ...input,
            appThread: {
              id: input.threadId,
              projectId: ProjectId.make("fixture-project"),
              title,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              runtimeMode: runtimePolicy.runtimeMode,
              interactionMode: runtimePolicy.interactionMode,
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: input.threadId,
              },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            providerThread,
            providerTurnOrdinal: 1,
            runId: RunId.make("fixture-run"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("fixture-attempt"),
            rootNodeId: NodeId.make("fixture-node"),
            message: {
              messageId: MessageId.make("fixture-message"),
              text: "Reply with the fixture result.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.flip);
      }
      expect(launches).toHaveLength(2);
      expect(launches[0]?.env).toMatchObject(expectedPresetSwitches);
      expect(launches[0]?.flags).toMatchObject(expectedPresetSwitches);
      expect(launches[1]?.env).toMatchObject(hostSwitches);
      expect(launches[1]?.flags?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBeUndefined();
      expect(launches[1]?.flags?.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          queryRunner,
          versionProbe(() => currentVersion),
          ModelGateway.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          PortScanner.layerTest,
          Layer.mock(Codex.CodexAppServerClientFactory)({}),
          Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/fixture/managed" }),
          GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
          ServerSettingsService.layerTest({ providerInstances: { [instanceId]: presetEntry } }),
          Layer.succeed(SpawnExecutableResolution, () => "/fixture/claude"),
          Layer.succeed(HostProcess.Environment, hostSwitches),
          Layer.succeed(HostProcess.Platform, "win32"),
        ).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-claude-" }),
          ),
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }),
);
