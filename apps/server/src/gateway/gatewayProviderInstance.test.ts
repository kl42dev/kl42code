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
