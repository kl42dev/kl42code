import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "@effect/vitest";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexError from "effect-codex-app-server/errors";
import {
  ClaudeSettings,
  ContextHandoffId,
  MessageId,
  MODEL_GATEWAY_DRIVER,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type GatewayPresetEntry,
  type OrchestrationV2ContextHandoff,
} from "@t3tools/contracts";
import {
  resolveContextFiles,
  UNKNOWN_CONTEXT_FILES_DECLARATION,
} from "@t3tools/provider-core/server/contextFiles";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Claude from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Codex from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { deliverContextHandoffs } from "../orchestration-v2/ContextHandoffDelivery.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { CodexDriver } from "../provider/Drivers/CodexDriver.ts";
import { CODEX_ENDPOINT_CREDENTIAL_VARIABLE } from "../provider/providerProcessEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as GatewayProviderInstance from "./gatewayProviderInstance.ts";
import * as ModelGateway from "./ModelGateway.ts";
import * as ModelGatewayConfiguration from "./ModelGatewayConfiguration.ts";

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

const claudePreset = {
  ...preset,
  config: { ...preset.config, harness: "claudeAgent" },
} satisfies GatewayPresetEntry;

const claudeTurn = (
  providerThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"],
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
) => {
  const time = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
  const { threadId, modelSelection } = sessionInput;
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("fixture-project"),
      title: "Gateway fixture",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: runtimePolicy.runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: time,
      updatedAt: time,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId,
    runId: RunId.make("fixture-run"),
    runOrdinal: 1,
    attemptId: RunAttemptId.make("fixture-attempt"),
    rootNodeId: NodeId.make("fixture-node"),
    providerTurnOrdinal: 1,
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("fixture-message"),
      text: "Fixture prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
};

const versionProcess = (output: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(output)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const grantStatus = (baseUrl: string, path: string, grant: Redacted.Redacted<string>) =>
  HttpClient.execute(
    HttpClientRequest.post(new URL(path, baseUrl)).pipe(
      HttpClientRequest.bearerToken(grant),
      HttpClientRequest.bodyText("{}", "application/json"),
    ),
  ).pipe(
    Effect.tap((response) => response.arrayBuffer),
    Effect.map((response) => response.status),
    Effect.provide(FetchHttpClient.layer),
    Effect.withTracerEnabled(false),
  );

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
    const versionStub = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.args.join(" ") !== "--version") {
          return Effect.die("The probe may only run the disposable version fixture.");
        }
        return Effect.succeed(versionProcess(currentVersion));
      }),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const homePath = path.join(stateDir, "model-gateway", instanceId, "codex");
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
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      const createdWithoutKey = yield* fs.exists(homePath);
      yield* store.set("model-gateway-glm", new TextEncoder().encode(key));
      expect((yield* instance.snapshot.refresh).gatewayStatus).toMatchObject({
        keyConfigured: true,
        readiness: "unavailable",
        reason: "unsupported-version",
      });
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      expect({
        createdWithoutKey,
        createdForUnsupportedVersion: yield* fs.exists(homePath),
      }).toEqual({
        createdWithoutKey: false,
        createdForUnsupportedVersion: false,
      });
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
          versionStub,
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

it.live.each(["process exit", "spawn failure", "revocation"] as const)(
  "ends a Codex grant on %s while the session scope is open",
  (end) =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const killed = yield* Deferred.make<void>();
      let grant: Redacted.Redacted<string> | undefined;
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected spawn.");
          if (command.args.join(" ") === "--version") {
            return Effect.succeed(versionProcess("codex-cli 0.171.0-alpha.13"));
          }
          const authorization = command.options.env?.[CODEX_ENDPOINT_CREDENTIAL_VARIABLE];
          if (authorization === undefined) return Effect.die("Expected a gateway grant.");
          grant = Redacted.isRedacted(authorization) ? authorization : Redacted.make(authorization);
          if (end === "spawn failure") {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "ChildProcess",
                method: "spawn",
                description: "Forced spawn failure.",
              }),
            );
          }
          const exitCode = Deferred.await(exited);
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...versionProcess(""),
              pid: ChildProcessSpawner.ProcessId(2),
              exitCode,
              isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
              kill: () =>
                Deferred.succeed(killed, undefined).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))),
                  Effect.asVoid,
                ),
              stdout: Stream.fromEffect(exitCode).pipe(Stream.drain),
            }),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const store = yield* ServerSecretStore.ServerSecretStore;
        const gateway = yield* ModelGateway.ModelGateway;
        yield* store.set(
          "model-gateway-glm",
          new TextEncoder().encode(SecureRandom.uuidV4Unsafe()),
        );
        const instance = yield* GatewayProviderInstance.create(instanceId, preset);
        const sessionScope = yield* Scope.fork(yield* Effect.scope);
        const opened = yield* instance.orchestrationAdapter
          .openSession(sessionInput)
          .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.result);
        const port = gateway.boundPort();
        if (port === undefined || grant === undefined)
          throw new Error("Expected a launched grant.");
        const admission = grantStatus(`http://127.0.0.1:${port}`, "/v1/responses", grant);
        expect(opened._tag).toBe(end === "spawn failure" ? "Failure" : "Success");

        if (end !== "spawn failure") {
          expect(yield* admission).toBe(503);
          if (end === "process exit") {
            yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
            expect(yield* Deferred.await(exited)).toBe(1);
          } else {
            yield* gateway.revokeInstance(instanceId);
            yield* Deferred.await(killed);
          }
        }
        expect(yield* admission).toBe(401);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Codex.layerAppServerClientFactory.pipe(
              Layer.provide(spawner),
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.mock(ProviderEventLoggers.ProviderEventLoggers, {
                  native: undefined,
                  canonical: undefined,
                }),
              ),
            ),
            spawner,
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {}),
            Layer.mock(CodexInstallation.CodexInstallation, {
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
            }),
            Layer.succeed(SpawnExecutableResolution, () => "/fixture/codex"),
            Layer.succeed(HostProcess.Environment, {}),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-codex-exit-" }),
            ),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
);

const claudeScenarios = [
  "stream end",
  "open failure",
  "initial flag failure",
  "live flag failure",
  "disable",
  "key clear",
  "managed endpoint",
  "managed policy",
  "disabled preset",
  "home setup failure",
] as const;

const claudeLaunchRefusals = {
  "managed endpoint": { readiness: "unavailable", reason: "managed-endpoint" },
  "managed policy": { readiness: "unavailable", reason: "managed-policy" },
  "disabled preset": { readiness: "unavailable", reason: "disabled" },
  "home setup failure": { readiness: "ready" },
} as const;

it.live.each(claudeScenarios)("manages a Claude gateway grant through %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gateway-claude-project-" });
    const entry =
      scenario === "disabled preset" ? { ...claudePreset, enabled: false } : claudePreset;
    const gatewayKey = SecureRandom.uuidV4Unsafe();
    const ambientValue = SecureRandom.uuidV4Unsafe();
    const streamEnd = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const openInputs: Claude.ClaudeAgentSdkQueryOpenInput[] = [];
    const models: string[] = [];
    const grants: Effect.Success<
      ReturnType<ModelGateway.ModelGateway["Service"]["acquireGrant"]>
    >[] = [];
    const updates: {
      readonly baseUrl: string | undefined;
      readonly matchesGrant: boolean;
      readonly excludesVendorKey: boolean;
      readonly sonnetModel: string | undefined;
    }[] = [];
    const unused = () => Effect.die("Unexpected Claude query method.");
    const runner = Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {
      allocateSessionId: Effect.succeed("11111111-2222-4333-8444-555555555555"),
      assertComplete: Effect.void,
      open: (input) =>
        Effect.suspend(() => {
          openInputs.push(input);
          if (scenario === "open failure") {
            return Effect.fail(
              new Claude.ClaudeAgentSdkQueryRunnerError({
                method: "open",
                cause: "Fixture failure.",
              }),
            );
          }
          return Effect.succeed({
            messages: Stream.fromEffect(Deferred.await(streamEnd)).pipe(Stream.drain),
            offer: (_message, onQueued) => Effect.sync(() => onQueued?.()),
            setModel: (model) => Effect.sync(() => void models.push(model)),
            applyFlagSettings: (settings) =>
              Effect.suspend(() => {
                const grant = grants.at(-1)?.credential;
                updates.push({
                  baseUrl: settings.env?.ANTHROPIC_BASE_URL,
                  matchesGrant:
                    grant !== undefined &&
                    settings.env?.ANTHROPIC_AUTH_TOKEN === Redacted.value(grant),
                  excludesVendorKey: !JSON.stringify(settings).includes(gatewayKey),
                  sonnetModel: settings.env?.ANTHROPIC_DEFAULT_SONNET_MODEL,
                });
                if (
                  scenario === "initial flag failure" ||
                  (scenario === "live flag failure" && updates.length > 1)
                ) {
                  return Effect.fail(
                    new Claude.ClaudeAgentSdkQueryRunnerError({
                      method: "applyFlagSettings",
                      cause: "Fixture failure.",
                    }),
                  );
                }
                return Effect.void;
              }),
            setPermissionMode: unused,
            renameSession: () => Effect.void,
            stopTask: unused,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: unused,
            mcpAuthenticate: unused,
            mcpSubmitOAuthCallbackUrl: unused,
            reconnectMcpServer: unused,
            callMcpTool: unused,
            listPermissionRules: Effect.succeed([]),
            interrupt: Effect.void,
            close: Deferred.succeed(closed, undefined).pipe(
              Effect.andThen(Deferred.succeed(streamEnd, undefined)),
              Effect.asVoid,
            ),
          } satisfies Claude.ClaudeAgentSdkQuerySession);
        }),
    });
    const versionStub = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) && command.args.join(" ") === "--version"
          ? Effect.succeed(versionProcess("2.1.330 (Claude Code)"))
          : Effect.die("Only the fixture version probe may spawn."),
      ),
    );
    const fixtureFiles = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      makeDirectory: (directory, options) =>
        scenario === "home setup failure" && path.basename(directory) === "claudeAgent"
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "makeDirectory",
                description: "Forced native home creation failure.",
              }),
            )
          : fs.makeDirectory(directory, options),
      readFileString: (file, encoding) =>
        file.endsWith("managed-settings.json")
          ? Effect.succeed(
              scenario === "managed endpoint"
                ? '{"env":{"ANTHROPIC_BASE_URL":"https://managed.invalid"}}'
                : "{}",
            )
          : fs.readFileString(file, encoding),
      readDirectory: (directory, options) =>
        directory.endsWith("managed-settings.d")
          ? Effect.succeed([])
          : fs.readDirectory(directory, options),
    });

    yield* Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const gateway = yield* ModelGateway.ModelGateway;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const homePath = path.join(stateDir, "model-gateway", instanceId, "claudeAgent");
      yield* store.set("model-gateway-glm", new TextEncoder().encode(gatewayKey));
      const instance = yield* GatewayProviderInstance.create(instanceId, entry).pipe(
        Effect.provideService(ModelGateway.ModelGateway, {
          ...gateway,
          acquireGrant: (input) =>
            gateway
              .acquireGrant(input)
              .pipe(Effect.tap((grant) => Effect.sync(() => void grants.push(grant)))),
        }),
      );
      expect(gateway.boundPort()).toBeUndefined();
      expect((yield* instance.snapshot.getSnapshot).setup?.canAuthenticate).toBe(false);
      const input = { ...sessionInput, runtimePolicy: { ...sessionInput.runtimePolicy, cwd } };
      const session = yield* instance.orchestrationAdapter.openSession(input);
      expect(gateway.boundPort()).toBeUndefined();
      const turn = claudeTurn(yield* session.ensureThread(input), input.runtimePolicy);
      const started = yield* session.startTurn(turn).pipe(Effect.result);
      if (
        scenario === "managed endpoint" ||
        scenario === "managed policy" ||
        scenario === "disabled preset" ||
        scenario === "home setup failure"
      ) {
        expect(started._tag).toBe("Failure");
        expect((yield* instance.snapshot.getSnapshot).gatewayStatus).toMatchObject(
          claudeLaunchRefusals[scenario],
        );
        expect(yield* fs.exists(homePath)).toBe(false);
        expect(openInputs).toHaveLength(0);
        expect(gateway.boundPort()).toBeUndefined();
        return;
      }

      const opened = openInputs[0];
      const grant = grants[0];
      if (opened === undefined || grant === undefined) throw new Error("Expected a Claude launch.");
      expect(openInputs).toHaveLength(1);
      expect(grants).toHaveLength(1);
      const admission = grantStatus(grant.baseUrl, "/v1/messages?beta=true", grant.credential);
      const { options } = opened;
      const publicSettings = typeof options.settings === "object" ? options.settings : undefined;
      expect(opened.gatewayManaged).toBe(true);
      expect(publicSettings?.apiKeyHelper).toBe("");
      expect(publicSettings?.env?.ANTHROPIC_BASE_URL).toBe(grant.baseUrl);
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe(homePath);
      const serialized = JSON.stringify(options);
      expect(
        [gatewayKey, ambientValue, Redacted.value(grant.credential)].some((value) =>
          serialized.includes(value),
        ),
      ).toBe(false);
      expect(
        Object.entries(options.env ?? {}).some(
          ([name, value]) => name.startsWith("ANTHROPIC_") && value !== undefined,
        ),
      ).toBe(false);

      if (scenario === "open failure" || scenario === "initial flag failure") {
        expect(started._tag).toBe("Failure");
        expect(updates).toHaveLength(scenario === "open failure" ? 0 : 1);
        if (scenario === "initial flag failure") expect(yield* Deferred.isDone(closed)).toBe(true);
        expect(yield* admission).toBe(401);
        return;
      }

      expect(started._tag).toBe("Success");
      expect(updates).toEqual([
        {
          baseUrl: grant.baseUrl,
          matchesGrant: true,
          excludesVendorKey: true,
          sonnetModel: "glm-5.3",
        },
      ]);
      expect(yield* admission).toBe(503);

      if (scenario === "disable" || scenario === "key clear") {
        yield* ModelGatewayConfiguration.configure(
          scenario === "disable"
            ? { operation: "setPresetEnabled", instanceId, enabled: false }
            : { operation: "clearVendorKey", vendor: "glm" },
        );
        expect(yield* admission).toBe(401);
        yield* Deferred.await(closed);
        return;
      }

      const running = Option.getOrThrow(
        yield* session.events.pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      const switched = yield* session
        .steerTurn({
          threadId: turn.threadId,
          runId: turn.runId,
          providerThread: turn.providerThread,
          providerTurnId: running.providerTurn.id,
          message: { ...turn.message, messageId: MessageId.make("fixture-steer") },
          modelSelection: { instanceId, model: "glm-5.3-flash" },
        })
        .pipe(Effect.result);
      expect(models).toEqual(["glm-5.3-flash"]);
      expect(openInputs).toHaveLength(1);
      expect(grants).toHaveLength(1);
      expect(updates[1]).toEqual({
        baseUrl: grant.baseUrl,
        matchesGrant: true,
        excludesVendorKey: true,
        sonnetModel: "glm-5.3-flash",
      });
      if (scenario === "stream end") {
        expect(Result.isSuccess(switched)).toBe(true);
        expect(yield* admission).toBe(503);
        yield* Deferred.succeed(streamEnd, undefined);
        yield* session.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status !== "running",
          ),
          Stream.runHead,
        );
      } else {
        expect(Result.isFailure(switched)).toBe(true);
      }
      expect(yield* admission).toBe(401);
      expect(yield* Deferred.isDone(closed)).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          runner,
          versionStub,
          ModelGateway.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          PortScanner.layerTest,
          Layer.mock(Codex.CodexAppServerClientFactory, {}),
          Layer.mock(CodexInstallation.CodexInstallation, { managedDirectory: "/fixture/managed" }),
          GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
          ServerSettingsService.layerTest(
            {
              providerInstances: { [instanceId]: { ...entry, driver: MODEL_GATEWAY_DRIVER } },
            },
            scenario === "managed policy"
              ? {
                  organization: "Fixture",
                  lockedSettings: [],
                  limits: { maxRuntimeMode: "approval-required" },
                }
              : undefined,
          ),
          Layer.succeed(SpawnExecutableResolution, () => "/fixture/claude"),
          Layer.succeed(HostProcess.HomeDirectory, cwd),
          Layer.succeed(HostProcess.Environment, {
            ProgramFiles: cwd,
            ANTHROPIC_API_KEY: ambientValue,
            ANTHROPIC_AUTH_TOKEN: ambientValue,
            ANTHROPIC_BASE_URL: "https://ambient.invalid",
            ANTHROPIC_FUTURE_FLAG: ambientValue,
          }),
        ).pipe(
          Layer.provideMerge(ServerConfig.layerTest(cwd, { prefix: "t3-gateway-claude-" })),
          Layer.provideMerge(fixtureFiles),
          Layer.provideMerge(NodeCrypto.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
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

it.live("publishes gateway preset static capabilities per harness and upstream wire family", () =>
  Effect.gen(function* () {
    const cases = [
      {
        harness: "codex" as const,
        preset: "kimi" as const,
        tokens: { input: true, output: true, cacheRead: true, cacheWrite: false, reasoning: false },
      },
      {
        harness: "codex" as const,
        preset: "glm" as const,
        tokens: { input: true, output: true, cacheRead: true, cacheWrite: false, reasoning: true },
      },
      {
        harness: "claudeAgent" as const,
        preset: "kimi" as const,
        tokens: { input: true, output: true, cacheRead: true, cacheWrite: true, reasoning: false },
      },
      {
        harness: "claudeAgent" as const,
        preset: "glm" as const,
        tokens: { input: true, output: true, cacheRead: true, cacheWrite: true, reasoning: false },
      },
    ];
    for (const item of cases) {
      const entry: GatewayPresetEntry = {
        driver: "modelGateway",
        displayName: `${item.harness}-${item.preset}`,
        enabled: true,
        config: { version: 1, harness: item.harness, preset: item.preset },
      };
      const instance = yield* GatewayProviderInstance.create(instanceId, entry);
      const snapshot = yield* instance.snapshot.getSnapshot;
      expect(snapshot.capabilities?.context?.manualCompaction).toBe(false);
      expect(snapshot.capabilities?.usage).toEqual({
        tokens: item.tokens,
        costSource: "none",
      });
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        versionProbe(() => "codex-cli 0.171.0-alpha.13"),
        ModelGateway.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
        ProviderInstallationGate.layer,
        PortScanner.layerTest,
        Layer.mock(Codex.CodexAppServerClientFactory)({}),
        Layer.mock(Claude.ClaudeAgentSdkQueryRunner)({}),
        Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/fixture/managed" }),
        GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
        ServerSettingsService.layerTest({ providerInstances: { [instanceId]: preset } }),
        Layer.succeed(SpawnExecutableResolution, () => "/fixture/bin"),
        Layer.succeed(HostProcess.Environment, {}),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-caps-" })),
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.live(
  "suppresses Claude local cost and enforces gateway token semantics while preserving direct Claude cost",
  () =>
    Effect.gen(function* () {
      type Usage = {
        readonly input_tokens: number;
        readonly output_tokens: number;
        readonly cache_read_input_tokens?: number;
        readonly cache_creation_input_tokens?: number;
      };
      type Assistant = {
        readonly id: string;
        readonly model?: string;
        readonly parentToolUseId?: string;
        readonly stopReason?: "tool_use" | "end_turn" | null;
        readonly usage?: Usage;
      };
      const messagesUsage = {
        input_tokens: 120,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 20,
        output_tokens: 35,
      };
      const scenarios: ReadonlyArray<{
        readonly label: string;
        readonly gateway: boolean;
        readonly model: string;
        readonly usage: Usage & {
          readonly output_tokens_details?: { readonly thinking_tokens: number };
        };
        readonly totalCostUsd: number;
        readonly assistants?: ReadonlyArray<Assistant>;
        readonly streamedUsage?: Usage;
        readonly numTurns?: number;
        readonly interrupted?: boolean;
      }> = [
        {
          label: "gateway-messages-single-response",
          gateway: true,
          model: "glm-5.3",
          usage: { ...messagesUsage, output_tokens_details: { thinking_tokens: 7 } },
          totalCostUsd: 0.42,
        },
        {
          label: "gateway-chat-completions-omits-synthetic-cache-write",
          gateway: true,
          model: "glm-5.3-flash",
          usage: {
            input_tokens: 80,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 0,
            output_tokens: 15,
          },
          totalCostUsd: 0,
        },
        {
          label: "gateway-placeholder-zero-is-unavailable",
          gateway: true,
          model: "glm-5.3-flash",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
          totalCostUsd: 0,
        },
        {
          label: "gateway-interrupted-after-completed-responses",
          gateway: true,
          model: "glm-5.3",
          usage: messagesUsage,
          totalCostUsd: 0,
          interrupted: true,
          assistants: [
            { id: "msg_tool", stopReason: "tool_use", usage: messagesUsage },
            { id: "msg_tool", stopReason: "tool_use", usage: messagesUsage },
            { id: "msg_subagent", parentToolUseId: "tool_child", usage: messagesUsage },
            { id: "msg_synthetic", model: "<synthetic>", usage: messagesUsage },
            { id: "msg_unfinished", stopReason: null, usage: messagesUsage },
          ],
          streamedUsage: {
            input_tokens: 15,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
            output_tokens: 4,
          },
        },
        {
          label: "gateway-tool-loop-missing-response-counters",
          gateway: true,
          model: "glm-5.3",
          usage: { ...messagesUsage, input_tokens: 135, output_tokens: 39 },
          totalCostUsd: 0,
          numTurns: 2,
          assistants: [
            { id: "msg_tool", stopReason: "tool_use", usage: messagesUsage },
            { id: "msg_answer", usage: { input_tokens: 15, output_tokens: 4 } },
          ],
        },
        {
          label: "direct-claude-keeps-provider-reported-cost",
          gateway: false,
          model: "claude-sonnet-4-6",
          usage: {
            ...messagesUsage,
          },
          totalCostUsd: 0.42,
        },
      ];

      let activeScenario = scenarios[0]!;
      const unused = () => Effect.die("Unexpected fixture query method.");
      const runner = Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {
        allocateSessionId: Effect.sync(() => SecureRandom.uuidV4Unsafe()),
        assertComplete: Effect.void,
        open: ({ options }) =>
          Effect.gen(function* () {
            const sent = yield* Deferred.make<void>();
            const done = yield* Deferred.make<void>();
            const scenario = activeScenario;
            const sessionId = options.sessionId ?? options.resume ?? SecureRandom.uuidV4Unsafe();
            const initMessage = {
              type: "system",
              subtype: "init",
              session_id: sessionId,
              uuid: SecureRandom.uuidV4Unsafe(),
              model: scenario.model,
              cwd: process.cwd(),
              tools: [],
              mcp_servers: [],
              permissionMode: "default",
              slash_commands: [],
              output_style: "default",
              skills: [],
              plugins: [],
              apiKeySource: "user",
              claude_code_version: "2.1.330",
            } as unknown as SDKMessage;
            const assistants: ReadonlyArray<Assistant> = scenario.assistants ?? [
              { id: "msg_single", usage: scenario.usage },
            ];
            const turnMessages = assistants.map(
              (assistant) =>
                ({
                  type: "assistant",
                  session_id: sessionId,
                  uuid: SecureRandom.uuidV4Unsafe(),
                  parent_tool_use_id: assistant.parentToolUseId ?? null,
                  message: {
                    id: assistant.id,
                    type: "message",
                    role: "assistant",
                    model: assistant.model ?? scenario.model,
                    content: [{ type: "text", text: "ok" }],
                    stop_reason:
                      assistant.stopReason === undefined ? "end_turn" : assistant.stopReason,
                    usage: assistant.usage,
                  },
                }) as unknown as SDKMessage,
            );
            if (scenario.streamedUsage !== undefined) {
              const frames = [
                {
                  type: "message_start",
                  message: {
                    id: "msg_streamed",
                    model: scenario.model,
                    usage: { input_tokens: 0, output_tokens: 0 },
                  },
                },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: scenario.streamedUsage,
                },
                { type: "message_stop" },
              ];
              turnMessages.push(
                ...frames.map(
                  (event) =>
                    ({
                      type: "stream_event",
                      session_id: sessionId,
                      uuid: SecureRandom.uuidV4Unsafe(),
                      parent_tool_use_id: null,
                      event,
                    }) as unknown as SDKMessage,
                ),
              );
            }
            if (!scenario.interrupted) {
              turnMessages.push({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: sessionId,
                uuid: SecureRandom.uuidV4Unsafe(),
                duration_ms: 10,
                duration_api_ms: 10,
                num_turns: scenario.numTurns ?? 1,
                result: "ok",
                total_cost_usd: scenario.totalCostUsd,
                usage: scenario.usage,
                modelUsage: {},
                permission_denials: [],
              } as unknown as SDKMessage);
            }
            return {
              messages: Stream.make(initMessage).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.await(sent)).pipe(
                    Stream.flatMap(() => Stream.fromIterable(turnMessages)),
                  ),
                ),
                Stream.concat(
                  scenario.interrupted
                    ? Stream.empty
                    : Stream.fromEffect(Deferred.await(done)).pipe(Stream.drain),
                ),
              ),
              offer: (_message, onQueued) =>
                Effect.sync(() => onQueued?.()).pipe(
                  Effect.andThen(Deferred.succeed(sent, undefined)),
                  Effect.asVoid,
                ),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: unused,
              renameSession: () => Effect.void,
              stopTask: unused,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: unused,
              mcpAuthenticate: unused,
              mcpSubmitOAuthCallbackUrl: unused,
              reconnectMcpServer: unused,
              callMcpTool: unused,
              listPermissionRules: Effect.succeed([]),
              interrupt: Effect.void,
              close: Deferred.succeed(done, undefined).pipe(Effect.asVoid),
            } satisfies Claude.ClaudeAgentSdkQuerySession;
          }),
      });

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const store = yield* ServerSecretStore.ServerSecretStore;
        yield* store.set(
          "model-gateway-glm",
          new TextEncoder().encode(SecureRandom.uuidV4Unsafe()),
        );
        const gatewayInstance = yield* GatewayProviderInstance.create(instanceId, claudePreset);
        const directId = ProviderInstanceId.make("claude-direct-fixture");
        const directAdapter = yield* Claude.createClaudeAdapterV2(
          {
            instanceId: directId,
            displayName: "Direct Claude",
            enabled: true,
            environment: [],
            config: decodeClaudeSettings({ homePath: path.join(config.baseDir, "direct-claude") }),
          },
          {},
        );

        const observed = new Map<
          string,
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "provider_turn.updated" }>
        >();
        for (const scenario of scenarios) {
          activeScenario = scenario;
          const adapter = scenario.gateway ? gatewayInstance.orchestrationAdapter : directAdapter;
          const modelSelection = {
            instanceId: scenario.gateway ? instanceId : directId,
            model: scenario.model,
          };
          const runtimePolicy = { ...sessionInput.runtimePolicy, cwd: config.baseDir };
          const input = {
            ...sessionInput,
            threadId: ThreadId.make(`thread-${scenario.label}`),
            providerSessionId: ProviderSessionId.make(`session-${scenario.label}`),
            modelSelection,
            runtimePolicy,
          };
          const session = yield* adapter.openSession(input);
          const providerThread = yield* session.ensureThread(input);
          const terminalFiber = yield* Effect.forkChild(
            session.events.pipe(
              Stream.filter(
                (
                  event,
                ): event is Extract<
                  ProviderAdapter.ProviderAdapterV2Event,
                  { type: "provider_turn.updated" }
                > =>
                  event.type === "provider_turn.updated" && event.providerTurn.status !== "running",
              ),
              Stream.runHead,
            ),
            { startImmediately: true },
          );
          yield* session.startTurn({
            ...claudeTurn(providerThread, runtimePolicy),
            threadId: input.threadId,
            modelSelection,
            appThread: {
              ...claudeTurn(providerThread, runtimePolicy).appThread,
              id: input.threadId,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: input.threadId,
              },
            },
          });
          observed.set(scenario.label, Option.getOrThrow(yield* Fiber.join(terminalFiber)));
        }

        const gatewayMessages = observed.get("gateway-messages-single-response")!.providerTurn;
        expect(gatewayMessages.cost).toBeUndefined();
        expect(gatewayMessages.turnTokenUsage).toEqual({
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 180,
          cachedInputTokens: 40,
          cacheCreationTokens: 20,
          outputTokens: 35,
          models: ["glm-5.3"],
        });

        const interrupted = observed.get(
          "gateway-interrupted-after-completed-responses",
        )!.providerTurn;
        expect(interrupted.status).toBe("failed");
        expect(interrupted.cost).toBeUndefined();
        expect(interrupted.turnTokenUsage).toMatchObject({
          usageStatus: "partial",
          inputTokens: 198,
          cachedInputTokens: 42,
          cacheCreationTokens: 21,
          outputTokens: 39,
        });

        const incomplete = observed.get(
          "gateway-tool-loop-missing-response-counters",
        )!.providerTurn;
        expect(incomplete.status).toBe("completed");
        expect(incomplete.turnTokenUsage).toMatchObject({
          usageStatus: "partial",
          inputTokens: 195,
          cachedInputTokens: 40,
          cacheCreationTokens: 20,
          outputTokens: 39,
        });

        const gatewayChat = observed.get(
          "gateway-chat-completions-omits-synthetic-cache-write",
        )!.providerTurn;
        expect(gatewayChat.cost).toBeUndefined();
        expect(gatewayChat.turnTokenUsage).toEqual({
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 15,
          models: ["glm-5.3-flash"],
        });

        const gatewayUnavailable = observed.get(
          "gateway-placeholder-zero-is-unavailable",
        )!.providerTurn;
        expect(gatewayUnavailable.cost).toBeUndefined();
        expect(gatewayUnavailable.turnTokenUsage).toEqual({
          usageStatus: "unavailable",
          usageScope: "main_agent",
          hasSubagents: false,
          models: ["glm-5.3-flash"],
        });

        const directTurn = observed.get("direct-claude-keeps-provider-reported-cost")!.providerTurn;
        expect(directTurn.cost).toEqual({
          amount: 0.42,
          currency: "USD",
          source: "providerReported",
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            runner,
            versionProbe(() => "2.1.330 (Claude Code)"),
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(Codex.CodexAppServerClientFactory)({}),
            Layer.mock(CodexInstallation.CodexInstallation)({
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: {
                [instanceId]: { ...claudePreset, driver: MODEL_GATEWAY_DRIVER },
              },
            }),
            Layer.succeed(SpawnExecutableResolution, () => "/fixture/claude"),
            Layer.succeed(HostProcess.Environment, {}),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-claude-usage-" }),
            ),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
);

it.live(
  "normalizes Codex gateway token counts once per turn with standard speed and wire-aware breakdowns",
  () =>
    Effect.gen(function* () {
      const cases = [
        {
          label: "glm-messages-tool-loop",
          model: "glm-5.3",
          notifications: [
            // Request 1 (tool call)
            {
              total: {
                totalTokens: 150,
                inputTokens: 120,
                cachedInputTokens: 30,
                cacheWriteInputTokens: 0,
                outputTokens: 30,
                reasoningOutputTokens: 0,
              },
              last: {
                totalTokens: 150,
                inputTokens: 120,
                cachedInputTokens: 30,
                cacheWriteInputTokens: 0,
                outputTokens: 30,
                reasoningOutputTokens: 0,
              },
            },
            // Duplicate of request 1 must not double-count.
            {
              total: {
                totalTokens: 150,
                inputTokens: 120,
                cachedInputTokens: 30,
                cacheWriteInputTokens: 0,
                outputTokens: 30,
                reasoningOutputTokens: 0,
              },
              last: {
                totalTokens: 150,
                inputTokens: 120,
                cachedInputTokens: 30,
                cacheWriteInputTokens: 0,
                outputTokens: 30,
                reasoningOutputTokens: 0,
              },
            },
            // Request 2 (final answer)
            {
              total: {
                totalTokens: 340,
                inputTokens: 280,
                cachedInputTokens: 110,
                cacheWriteInputTokens: 0,
                outputTokens: 60,
                reasoningOutputTokens: 0,
              },
              last: {
                totalTokens: 190,
                inputTokens: 160,
                cachedInputTokens: 80,
                cacheWriteInputTokens: 0,
                outputTokens: 30,
                reasoningOutputTokens: 0,
              },
            },
          ],
        },
        {
          label: "glm-chat-completions-reasoning",
          model: "glm-5.3-flash",
          notifications: [
            {
              total: {
                totalTokens: 140,
                inputTokens: 100,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 40,
                reasoningOutputTokens: 12,
              },
              last: {
                totalTokens: 140,
                inputTokens: 100,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 40,
                reasoningOutputTokens: 12,
              },
            },
          ],
        },
      ] as const;

      let activeCase: (typeof cases)[number] = cases[0];
      const clientFactory = Layer.succeed(Codex.CodexAppServerClientFactory, {
        open: () =>
          Effect.gen(function* () {
            const currentCase = activeCase;
            const nativeThreadId = `thread-${currentCase.label}`;
            const nativeTurnId = `turn-${currentCase.label}`;
            const handlers = new Map<
              string,
              (payload: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>
            >();
            const closed = yield* Deferred.make<never, CodexError.CodexAppServerError>();
            const emit = (method: string, params: unknown) =>
              handlers.get(method)?.(params) ?? Effect.void;
            const requestImpl = (method: string) => {
              if (method === "config/read") {
                return Effect.succeed({ config: { mcp_servers: {} } });
              }
              if (method === "initialize") {
                return Effect.succeed({
                  userAgent: "T3 Code/0.171.0-alpha.13",
                  codexHome: "/fixture/codex",
                  platformFamily: "unix",
                  platformOs: "macos",
                });
              }
              if (method === "thread/start") {
                return Effect.succeed({
                  thread: {
                    id: nativeThreadId,
                    sessionId: nativeThreadId,
                    projectId: null,
                    forkedFromId: null,
                    preview: "",
                    ephemeral: false,
                    modelProvider: "openai",
                    createdAt: 1_782_622_440,
                    updatedAt: 1_782_622_440,
                    status: { type: "idle" },
                    path: `/fixture/${nativeThreadId}.jsonl`,
                    cwd: process.cwd(),
                    cliVersion: "0.171.0-alpha.13",
                    source: "vscode",
                    threadSource: null,
                    agentNickname: null,
                    agentRole: null,
                    gitInfo: null,
                    name: null,
                    turns: [],
                  },
                  model: currentCase.model,
                  modelProvider: "openai",
                  serviceTier: null,
                  cwd: process.cwd(),
                  instructionSources: [],
                  approvalPolicy: "on-request",
                  approvalsReviewer: "user",
                  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
                  reasoningEffort: "medium",
                });
              }
              if (method === "turn/start") {
                return Effect.gen(function* () {
                  yield* Effect.forkScoped(
                    Effect.gen(function* () {
                      yield* emit("turn/started", {
                        threadId: nativeThreadId,
                        turn: { id: nativeTurnId, items: [], status: "inProgress", error: null },
                      });
                      for (const tokenUsage of currentCase.notifications) {
                        yield* emit("thread/tokenUsage/updated", {
                          threadId: nativeThreadId,
                          turnId: nativeTurnId,
                          tokenUsage: { ...tokenUsage, modelContextWindow: 1_000_000 },
                        });
                      }
                      yield* emit("turn/completed", {
                        threadId: nativeThreadId,
                        turn: { id: nativeTurnId, items: [], status: "completed", error: null },
                      });
                    }).pipe(Effect.ignore),
                  );
                  return {
                    turn: { id: nativeTurnId, items: [], status: "inProgress", error: null },
                  };
                });
              }
              return Effect.succeed({});
            };
            const client: CodexClient.CodexAppServerClient["Service"] = {
              raw: {
                request: (method: string) => requestImpl(method),
                notify: () => Effect.void,
              } as unknown as CodexClient.CodexAppServerClient["Service"]["raw"],
              awaitTermination: Deferred.await(closed),
              request: ((method: string) =>
                requestImpl(method)) as CodexClient.CodexAppServerClient["Service"]["request"],
              notify: () => Effect.void,
              handleServerRequest: () => Effect.void,
              handleServerNotification: (method, handler) =>
                Effect.sync(() => {
                  handlers.set(
                    method,
                    handler as (
                      payload: unknown,
                    ) => Effect.Effect<void, CodexError.CodexAppServerError>,
                  );
                }),
              handleUnknownServerRequest: () => Effect.void,
              handleUnknownServerNotification: () => Effect.void,
            };
            return client;
          }),
      });

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const store = yield* ServerSecretStore.ServerSecretStore;
        yield* store.set(
          "model-gateway-glm",
          new TextEncoder().encode(SecureRandom.uuidV4Unsafe()),
        );
        const instance = yield* GatewayProviderInstance.create(instanceId, preset);
        for (const item of cases) {
          activeCase = item;
          const modelSelection = { instanceId, model: item.model };
          const runtimePolicy = { ...sessionInput.runtimePolicy, cwd: config.baseDir };
          const input = {
            ...sessionInput,
            threadId: ThreadId.make(`codex-${item.label}`),
            providerSessionId: ProviderSessionId.make(`codex-session-${item.label}`),
            modelSelection,
            runtimePolicy,
          };
          const session = yield* instance.orchestrationAdapter.openSession(input);
          const providerThread = yield* session.ensureThread(input);
          const terminalFiber = yield* Effect.forkChild(
            session.events.pipe(
              Stream.filter(
                (
                  event,
                ): event is Extract<
                  ProviderAdapter.ProviderAdapterV2Event,
                  { type: "provider_turn.updated" }
                > =>
                  event.type === "provider_turn.updated" && event.providerTurn.status !== "running",
              ),
              Stream.runHead,
            ),
            { startImmediately: true },
          );
          yield* session.startTurn({
            ...claudeTurn(providerThread, runtimePolicy),
            threadId: input.threadId,
            modelSelection,
            appThread: {
              ...claudeTurn(providerThread, runtimePolicy).appThread,
              id: input.threadId,
              providerInstanceId: instanceId,
              modelSelection,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: input.threadId,
              },
            },
          });
          const terminal = Option.getOrThrow(yield* Fiber.join(terminalFiber));
          expect(terminal.usageSpeed).toBeUndefined();
          expect(terminal.requestTokenUsage).toBeUndefined();
          expect(terminal.providerTurn.cost).toBeUndefined();
          if (item.label === "glm-messages-tool-loop") {
            expect(terminal.providerTurn.turnTokenUsage).toEqual({
              usageStatus: "partial",
              usageScope: "main_agent",
              hasSubagents: false,
              inputTokens: 280,
              cachedInputTokens: 110,
              outputTokens: 60,
            });
          } else {
            expect(terminal.providerTurn.turnTokenUsage).toEqual({
              usageStatus: "partial",
              usageScope: "main_agent",
              hasSubagents: false,
              inputTokens: 100,
              outputTokens: 40,
              reasoningTokens: 12,
            });
          }
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            clientFactory,
            versionProbe(() => "codex-cli 0.171.0-alpha.13"),
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(Claude.ClaudeAgentSdkQueryRunner)({}),
            Layer.mock(CodexInstallation.CodexInstallation)({
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
            }),
            Layer.succeed(SpawnExecutableResolution, () => "/fixture/codex"),
            Layer.succeed(HostProcess.Environment, {}),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-codex-usage-" }),
            ),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
);

it.live(
  "refuses file-kind image attachments on both harnesses and refuses images before Codex handoff injection",
  () =>
    Effect.gen(function* () {
      const claudeOpens: Claude.ClaudeAgentSdkQueryOpenInput[] = [];
      const injectedRequests: unknown[] = [];
      const turnStartRequests: unknown[] = [];

      const claudeRunner = Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {
        allocateSessionId: Effect.sync(() => SecureRandom.uuidV4Unsafe()),
        assertComplete: Effect.void,
        open: (input) =>
          Effect.sync(() => {
            claudeOpens.push(input);
          }).pipe(
            Effect.andThen(
              new Claude.ClaudeAgentSdkQueryRunnerError({
                method: "open",
                cause: "Unexpected Claude launch during image refusal test.",
              }),
            ),
          ),
      });

      const codexClientFactory = Layer.succeed(Codex.CodexAppServerClientFactory, {
        open: () =>
          Effect.gen(function* () {
            const nativeThreadId = "thread-gateway-image-refusal";
            const closed = yield* Deferred.make<never, CodexError.CodexAppServerError>();
            const requestImpl = (method: string, params?: unknown) => {
              if (method === "config/read") {
                return Effect.succeed({ config: { mcp_servers: {} } });
              }
              if (method === "initialize") {
                return Effect.succeed({
                  userAgent: "T3 Code/0.171.0-alpha.13",
                  codexHome: "/fixture/codex",
                  platformFamily: "unix",
                  platformOs: "macos",
                });
              }
              if (method === "thread/start") {
                return Effect.succeed({
                  thread: {
                    id: nativeThreadId,
                    sessionId: nativeThreadId,
                    projectId: null,
                    forkedFromId: null,
                    preview: "",
                    ephemeral: false,
                    modelProvider: "openai",
                    createdAt: 1_782_622_440,
                    updatedAt: 1_782_622_440,
                    status: { type: "idle" },
                    path: `/fixture/${nativeThreadId}.jsonl`,
                    cwd: process.cwd(),
                    cliVersion: "0.171.0-alpha.13",
                    source: "vscode",
                    threadSource: null,
                    agentNickname: null,
                    agentRole: null,
                    gitInfo: null,
                    name: null,
                    turns: [],
                  },
                  model: "glm-5.3",
                  modelProvider: "openai",
                  serviceTier: null,
                  cwd: process.cwd(),
                  instructionSources: [],
                  approvalPolicy: "on-request",
                  approvalsReviewer: "user",
                  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
                  reasoningEffort: "medium",
                });
              }
              if (method === "thread/inject_items") {
                injectedRequests.push(params);
                return Effect.succeed({});
              }
              if (method === "turn/start") {
                turnStartRequests.push(params);
                return Effect.succeed({
                  turn: { id: "turn-unexpected", items: [], status: "inProgress", error: null },
                });
              }
              return Effect.succeed({});
            };
            const client: CodexClient.CodexAppServerClient["Service"] = {
              raw: {
                request: (method: string, params?: unknown) => requestImpl(method, params),
                notify: () => Effect.void,
              } as unknown as CodexClient.CodexAppServerClient["Service"]["raw"],
              awaitTermination: Deferred.await(closed),
              request: ((method: string, params?: unknown) =>
                requestImpl(
                  method,
                  params,
                )) as CodexClient.CodexAppServerClient["Service"]["request"],
              notify: () => Effect.void,
              handleServerRequest: () => Effect.void,
              handleServerNotification: () => Effect.void,
              handleUnknownServerRequest: () => Effect.void,
              handleUnknownServerNotification: () => Effect.void,
            };
            return client;
          }),
      });

      const versionStub = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.args.join(" ") !== "--version") {
            return Effect.die("Only the fixture version probe may spawn.");
          }
          const isClaude = command.command.includes("claude");
          return Effect.succeed(
            versionProcess(isClaude ? "2.1.330 (Claude Code)" : "codex-cli 0.171.0-alpha.13"),
          );
        }),
      );

      const claudeInstanceId = ProviderInstanceId.make("model-gateway-claude-img");
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const gateway = yield* ModelGateway.ModelGateway;
        yield* store.set(
          "model-gateway-glm",
          new TextEncoder().encode(SecureRandom.uuidV4Unsafe()),
        );

        const pngAttachment: ChatAttachment = {
          type: "image",
          id: "gateway-img-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const filePngAttachment: ChatAttachment = {
          type: "file",
          id: "gateway-file-img-1",
          name: "document-photo.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const fileSvgAttachment: ChatAttachment = {
          type: "file",
          id: "gateway-file-svg-1",
          name: "diagram.svg",
          mimeType: "image/svg+xml",
          sizeBytes: 4,
        };
        const textFileAttachment: ChatAttachment = {
          type: "file",
          id: "gateway-file-txt-1",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        };
        for (const attachment of [pngAttachment, filePngAttachment]) {
          const savedPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment,
          });
          if (savedPath === null) throw new Error("Expected a saved attachment path.");
          yield* fs.makeDirectory(path.dirname(savedPath), { recursive: true });
          yield* fs.writeFile(savedPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        }

        // 1. Claude gateway preset refuses file-kind image attachments up front before launching.
        const claudeInstance = yield* GatewayProviderInstance.create(
          claudeInstanceId,
          claudePreset,
        );
        const claudeRuntimePolicy = { ...sessionInput.runtimePolicy, cwd: config.baseDir };
        const claudeModelSelection = { instanceId: claudeInstanceId, model: "glm-5.3" };
        const claudeSessionInput = {
          ...sessionInput,
          modelSelection: claudeModelSelection,
          runtimePolicy: claudeRuntimePolicy,
        };
        const claudeSession =
          yield* claudeInstance.orchestrationAdapter.openSession(claudeSessionInput);
        const claudeThread = yield* claudeSession.ensureThread(claudeSessionInput);
        for (const attachment of [filePngAttachment, fileSvgAttachment]) {
          const baseTurn = claudeTurn(claudeThread, claudeRuntimePolicy);
          const result = yield* claudeSession
            .startTurn({
              ...baseTurn,
              modelSelection: claudeModelSelection,
              appThread: {
                ...baseTurn.appThread,
                providerInstanceId: claudeInstanceId,
                modelSelection: claudeModelSelection,
              },
              message: { ...baseTurn.message, attachments: [attachment] },
            })
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure._tag).toBe("ProviderAdapterProtocolError");
            if (result.failure._tag === "ProviderAdapterProtocolError") {
              expect(result.failure.detail).toBe(
                "Images are unavailable on model gateway presets.",
              );
            }
          }
        }
        const claudeSteerResult = yield* claudeSession
          .steerTurn({
            threadId: claudeSessionInput.threadId,
            runId: RunId.make("fixture-run"),
            providerThread: claudeThread,
            providerTurnId: ProviderTurnId.make("fixture-turn"),
            message: {
              ...claudeTurn(claudeThread, claudeRuntimePolicy).message,
              attachments: [filePngAttachment],
            },
            modelSelection: claudeModelSelection,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(claudeSteerResult)).toBe(true);
        if (
          Result.isFailure(claudeSteerResult) &&
          claudeSteerResult.failure._tag === "ProviderAdapterProtocolError"
        ) {
          expect(claudeSteerResult.failure.detail).toBe(
            "Images are unavailable on model gateway presets.",
          );
        }
        expect(claudeOpens).toHaveLength(0);
        expect(gateway.boundPort()).toBeUndefined();

        // 2. Codex gateway preset refuses images (including file-kind images) in prepareStartTurn
        //    before pending handoffs are injected or persisted.
        const codexInstance = yield* GatewayProviderInstance.create(instanceId, preset);
        const codexRuntimePolicy = { ...sessionInput.runtimePolicy, cwd: config.baseDir };
        const codexSessionInput = { ...sessionInput, runtimePolicy: codexRuntimePolicy };
        const codexSession =
          yield* codexInstance.orchestrationAdapter.openSession(codexSessionInput);
        const codexThread = yield* codexSession.ensureThread(codexSessionInput);
        expect(codexSession.prepareStartTurn).toBeDefined();
        expect(codexSession.injectHistory).toBeDefined();

        const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
        const pendingHandoff: OrchestrationV2ContextHandoff = {
          id: ContextHandoffId.make("handoff:gateway-image"),
          threadId: codexSessionInput.threadId,
          targetRunId: RunId.make("fixture-run"),
          fromProviderThreadIds: [],
          toProviderThreadId: codexThread.id,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: "",
          history: {
            messages: [
              {
                itemId: TurnItemId.make("item:prior"),
                role: "user",
                text: "Prior conversation context",
                threadId: codexSessionInput.threadId,
                runId: RunId.make("run:prior"),
                providerThreadId: ProviderThreadId.make("provider-thread:prior"),
                status: "completed",
                kind: "user_message",
              },
            ],
            coverage: "Historical context.",
            omittedItems: 0,
          },
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
        };

        const persistedHandoffs: OrchestrationV2ContextHandoff[] = [];
        for (const attachment of [pngAttachment, filePngAttachment]) {
          const baseTurn = claudeTurn(codexThread, codexRuntimePolicy);
          const turn = {
            ...baseTurn,
            message: { ...baseTurn.message, attachments: [attachment] },
          };
          const outcome = yield* Effect.gen(function* () {
            const prepared = yield* codexSession.prepareStartTurn!(turn);
            yield* deliverContextHandoffs({
              handoffs: [pendingHandoff],
              providerThread: codexThread,
              budget: 100_000,
              alreadyDeliveredItemIds: new Set(),
              inject: (history) =>
                codexSession.injectHistory!({ providerThread: codexThread, ...history }),
              persist: (handoff) =>
                Effect.sync(() => {
                  persistedHandoffs.push(handoff);
                }),
            });
            yield* codexSession.startTurn(prepared);
          }).pipe(Effect.result);

          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) {
            expect(outcome.failure._tag).toBe("ProviderAdapterProtocolError");
            if (outcome.failure._tag === "ProviderAdapterProtocolError") {
              expect(outcome.failure.detail).toBe(
                "Images are unavailable on model gateway presets.",
              );
            }
          }
          expect(injectedRequests).toHaveLength(0);
          expect(persistedHandoffs).toHaveLength(0);
          expect(turnStartRequests).toHaveLength(0);
        }

        // Non-image files still pass prepareStartTurn without error.
        const textTurn = {
          ...claudeTurn(codexThread, codexRuntimePolicy),
          message: {
            ...claudeTurn(codexThread, codexRuntimePolicy).message,
            attachments: [textFileAttachment],
          },
        };
        const preparedText = yield* codexSession.prepareStartTurn!(textTurn).pipe(Effect.result);
        expect(Result.isSuccess(preparedText)).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            claudeRunner,
            codexClientFactory,
            versionStub,
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(CodexInstallation.CodexInstallation)({
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: {
                [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER },
                [claudeInstanceId]: { ...claudePreset, driver: MODEL_GATEWAY_DRIVER },
              },
            }),
            Layer.succeed(SpawnExecutableResolution, (command) => `/fixture/${command}`),
            Layer.succeed(HostProcess.Environment, {}),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-image-refusal-" }),
            ),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
);

it.live(
  "exposes harness context-file declarations and isolated user config dirs for gateway presets",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gateway-context-files-" });
      const realRoot = yield* fs.realPath(root);
      const hostHome = path.join(realRoot, "host-home");
      const workspace = path.join(realRoot, "workspace");
      const writeFile = (filePath: string, content: string) =>
        fs
          .makeDirectory(path.dirname(filePath), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(filePath, content)));

      yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
      yield* writeFile(path.join(hostHome, ".claude", "CLAUDE.md"), "host claude");
      yield* writeFile(path.join(hostHome, ".codex", "AGENTS.md"), "host codex");
      yield* writeFile(path.join(workspace, "CLAUDE.md"), "workspace claude");
      yield* writeFile(path.join(workspace, ".claude", "rules", "style.md"), "workspace rule");
      yield* writeFile(path.join(workspace, "AGENTS.md"), "workspace agents");

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const platform = yield* HostProcess.Platform;
        const cases = [
          {
            harness: "claudeAgent" as const,
            entry: claudePreset,
            expectedDeclaration: ClaudeDriver.contextFiles,
            userFile: "CLAUDE.md",
            expectedPaths: [
              path.join(config.stateDir, "model-gateway", instanceId, "claudeAgent", "CLAUDE.md"),
              path.join(workspace, "CLAUDE.md"),
              path.join(workspace, ".claude", "rules", "style.md"),
            ],
          },
          {
            harness: "codex" as const,
            entry: preset,
            expectedDeclaration: CodexDriver.contextFiles,
            userFile: "AGENTS.md",
            expectedPaths: [
              path.join(config.stateDir, "model-gateway", instanceId, "codex", "AGENTS.md"),
              path.join(workspace, "AGENTS.md"),
            ],
          },
        ] as const;

        for (const item of cases) {
          const expectedHome = path.join(
            config.stateDir,
            "model-gateway",
            instanceId,
            item.harness,
          );
          yield* writeFile(path.join(expectedHome, item.userFile), `preset ${item.harness}`);
          const instance = yield* GatewayProviderInstance.create(instanceId, item.entry);
          expect(instance.contextFiles).toBe(item.expectedDeclaration);
          expect(instance.contextFilesConfig).toEqual({ userConfigDir: expectedHome });

          const resolved = yield* resolveContextFiles({
            cwd: workspace,
            projectRoot: workspace,
            homeDirectory: hostHome,
            platform,
            declaration: instance.contextFiles ?? UNKNOWN_CONTEXT_FILES_DECLARATION,
            ...instance.contextFilesConfig,
            includeHostEntries: true,
          });
          expect(resolved.files.map((file) => file.path)).toEqual(item.expectedPaths);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            versionProbe(() => "codex-cli 0.171.0-alpha.13"),
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(Codex.CodexAppServerClientFactory)({}),
            Layer.mock(Claude.ClaudeAgentSdkQueryRunner)({}),
            Layer.mock(CodexInstallation.CodexInstallation)({
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
            }),
            Layer.succeed(SpawnExecutableResolution, () => "/fixture/bin"),
            Layer.succeed(HostProcess.Environment, {}),
            Layer.succeed(HostProcess.HomeDirectory, hostHome),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(realRoot, { prefix: "t3-gateway-ctx-state-" }),
            ),
            Layer.provideMerge(NodeCrypto.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
