import {
  ClaudeSettings,
  CodexSettings,
  decodeGatewayPresetEntry,
  type GatewayPresetEntry,
  type GatewayStatus,
  type ModelSelection,
  type ProviderInstanceId,
  ProviderSetupError,
  type ServerProvider,
  type ServerProviderCapabilities,
  TextGenerationError,
} from "@t3tools/contracts";
import { isImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { defaultProviderContinuationIdentity } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { buildServerProvider, spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";

import * as ServerConfig from "../config.ts";
import * as Claude from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Codex from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import { CLAUDE_CONTEXT_FILES } from "../provider/Drivers/ClaudeDriver.ts";
import { CODEX_CONTEXT_FILES } from "../provider/Drivers/CodexDriver.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "../provider/Drivers/ClaudeSkills.ts";
import { resolveClaudeEndpointFlags } from "../provider/providerEndpointStatus.ts";
import {
  endpointDiagnosticRedactor,
  mergeProviderProcessEnvironment,
} from "../provider/providerProcessEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import { findGatewayRoute, gatewayRoutes } from "./catalog.ts";
import { gatewayPresetDriver } from "./presetDriver.ts";
import codexCatalogFixture from "./fixtures/codex-model-catalog.json" with { type: "json" };
import messagesFixture from "./fixtures/messages.json" with { type: "json" };
import responsesFixture from "./fixtures/responses.json" with { type: "json" };
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGateway from "./ModelGateway.ts";

const codexPin = responsesFixture.pin.cli;
const claudePin = messagesFixture.pin.cli;
const codexDefaults = Schema.decodeSync(CodexSettings)({});
const claudeDefaults = Schema.decodeSync(ClaudeSettings)({});
const quoteCatalogPath = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const encodeCatalog = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const codexTemplate = codexCatalogFixture.models[0];
if (codexTemplate === undefined)
  throw new Error("The gateway Codex catalog is missing its template.");
const codexModelMessages = {
  ...codexTemplate.model_messages,
  instructions_template:
    "You are a coding assistant. Use the available tools to inspect the workspace, make the requested changes, and verify the result.",
};
const claudeGatewaySwitches = {
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
  CLAUDE_CODE_DISABLE_THINKING: "1",
} as const;

const unavailableReasons = {
  disabled: "The model gateway preset is disabled.",
  "missing-key": "Configure the vendor key for this environment.",
  "runtime-missing": "Install the gateway-compatible harness on this environment.",
  "unsupported-version": "This harness version has not been qualified for the model gateway.",
  "managed-endpoint":
    "A managed provider setting takes precedence over the model gateway endpoint.",
  "managed-policy": "This environment's provider policy prevents using the model gateway preset.",
  "preset-changed": "The model gateway preset was removed or changed.",
  "listener-unavailable": "The model gateway listener could not start.",
} as const;

const unsupportedText = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Application text generation is unavailable on model gateway presets.",
    }),
  );

const textGeneration: ProviderInstance["textGeneration"] = {
  generateBranchName: () => unsupportedText("generateBranchName"),
  generateCommitMessage: () => unsupportedText("generateCommitMessage"),
  generatePrContent: () => unsupportedText("generatePrContent"),
  generateReviewGuide: () => unsupportedText("generateReviewGuide"),
  generateThreadTitle: () => unsupportedText("generateThreadTitle"),
  generateTranscriptionPostProcessing: () => unsupportedText("generateTranscriptionPostProcessing"),
};

export function gatewayStaticCapabilities(
  harness: GatewayPresetEntry["config"]["harness"],
  preset: GatewayPresetEntry["config"]["preset"],
): ServerProviderCapabilities {
  const base =
    harness === "codex" ? Codex.codexStaticCapabilities : Claude.claudeStaticCapabilities;
  const routes = gatewayRoutes.filter((route) => route.vendor === preset);
  const hasMessagesUpstream = routes.some((route) => route.wire === "messages");
  const hasChatUpstream = routes.some((route) => route.wire === "chat-completions");
  return {
    ...base,
    context: {
      ...base.context,
      manualCompaction: false,
    },
    usage: {
      tokens: {
        input: true,
        output: true,
        cacheRead: true,
        cacheWrite: harness === "claudeAgent" && hasMessagesUpstream,
        reasoning: harness === "codex" && hasChatUpstream,
      },
      costSource: "none",
    },
  };
}

export const create = Effect.fn("GatewayProviderInstance.create")(function* (
  instanceId: ProviderInstanceId,
  entry: GatewayPresetEntry,
) {
  const { harness, preset } = entry.config;
  const driver = gatewayPresetDriver(entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService;
  const credentials = yield* GatewayCredentials.GatewayCredentials;
  const gateway = yield* ModelGateway.ModelGateway;
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const host = yield* HostProcess.Environment;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const homePath = path.join(config.stateDir, "model-gateway", instanceId, harness);
  const claudeBase = {
    ...claudeDefaults,
    homePath,
    idleCompaction: "off",
    ignoreMachineProviderVariables: true,
  } satisfies ClaudeSettings;
  const codexBase = {
    ...codexDefaults,
    homePath,
    ignoreMachineProviderVariables: true,
  } satisfies CodexSettings;
  const environment = yield* mergeProviderProcessEnvironment(
    harness,
    { ignoreMachineProviderVariables: true },
    [],
    host,
  );
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeBase, {
    ...environment,
    ...claudeGatewaySwitches,
  });
  const routes = gatewayRoutes.filter((route) => route.vendor === preset);
  const models = routes.map((route) => ({
    slug: route.id,
    name: route.name,
    isCustom: false,
    isDefault: route.isDefault,
    supportsTextGeneration: false,
    capabilities: { optionDescriptors: [] },
  }));
  const probeContext = yield* Effect.context<Effect.Services<ReturnType<typeof spawnAndCollect>>>();

  const probeRuntime = Effect.fn("GatewayProviderInstance.probeRuntime")(function* () {
    const policy = settings.managedPolicy;
    if (
      ManagedProviders.disallowedDriverReason(policy, driver) !== undefined ||
      policy?.limits?.maxRuntimeMode !== undefined
    )
      return { reason: "managed-policy" } as const;
    if (policy?.limits?.providers?.lockedInstanceFields?.[driver] !== undefined)
      return { reason: "managed-endpoint" } as const;
    if (harness === "claudeAgent") {
      const managed = yield* readClaudeSettingsEnv(
        claudeBase,
        undefined,
        claudeEnvironment,
        "managed",
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (managed.ANTHROPIC_BASE_URL !== undefined) return { reason: "managed-endpoint" } as const;
    }

    const command = harness === "codex" ? "codex" : "claude";
    const expected = harness === "codex" ? codexPin : claudePin;
    const local = resolveExecutable(command, platform, environment);
    if (local !== undefined) {
      const binaryPath =
        harness === "claudeAgent"
          ? yield* resolveClaudeSdkExecutablePath(local, claudeEnvironment)
          : local;
      const probe = yield* spawnAndCollect(
        binaryPath,
        ChildProcess.make(binaryPath, ["--version"], {
          env: harness === "codex" ? { ...environment, CODEX_HOME: homePath } : claudeEnvironment,
          extendEnv: false,
          stdin: "ignore",
        }),
        { maxStdoutBytes: 1024 },
      ).pipe(Effect.provide(probeContext), Effect.timeout("4 seconds"), Effect.option);
      if (Option.isSome(probe) && probe.value.code === 0) {
        const output = probe.value.stdout.trim();
        const matches =
          harness === "codex"
            ? output === `codex-cli ${expected}`
            : output === expected || output === `${expected} (Claude Code)`;
        if (matches) return { binaryPath, version: expected } as const;
      }
    }
    if (harness === "codex" && codexInstallation.resolveManaged !== undefined) {
      const installed = yield* codexInstallation.resolveManaged().pipe(Effect.option);
      if (Option.isSome(installed)) {
        if (installed.value.version === expected) {
          return { binaryPath: installed.value.executablePath, version: expected } as const;
        }
        return { reason: "unsupported-version" } as const;
      }
    }
    return { reason: local === undefined ? "runtime-missing" : "unsupported-version" } as const;
  });

  const snapshotNow = Effect.fn("GatewayProviderInstance.snapshot")(function* () {
    const hasKey = yield* credentials.isConfigured(preset);
    const runtime = entry.enabled && hasKey ? yield* probeRuntime() : undefined;
    const reason = !entry.enabled ? "disabled" : !hasKey ? "missing-key" : runtime?.reason;
    const version = runtime?.version ?? null;
    const gatewayStatus: GatewayStatus =
      reason === undefined
        ? { preset, keyConfigured: hasKey, readiness: "ready" }
        : { preset, keyConfigured: hasKey, readiness: "unavailable", reason };
    return {
      ...buildServerProvider({
        presentation: { displayName: entry.displayName },
        enabled: entry.enabled,
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        models,
        probe: {
          installed: version !== null,
          version,
          status: reason === undefined ? "ready" : "error",
          auth: { status: hasKey ? "unknown" : "unauthenticated" },
        },
      }),
      instanceId,
      driver,
      capabilities: gatewayStaticCapabilities(harness, preset),
      gatewayStatus,
      supportsTextGeneration: false,
      ...(reason === undefined
        ? {}
        : { availability: "unavailable", unavailableReason: unavailableReasons[reason] }),
    } satisfies ServerProvider;
  });

  const unavailable = (reason: keyof typeof unavailableReasons) =>
    new ProviderSetupError({
      instanceId,
      operation: "session",
      detail: unavailableReasons[reason],
    });
  const acquireLaunch = Effect.fn("GatewayProviderInstance.acquireLaunch")(function* (
    prepare: Effect.Effect<void, ProviderSetupError>,
  ) {
    return yield* settings
      .withSettingsSnapshot(
        Effect.fnUntraced(function* (current) {
          const saved = decodeGatewayPresetEntry(current.providerInstances[instanceId]);
          if (
            Option.isNone(saved) ||
            saved.value.config.preset !== preset ||
            saved.value.config.harness !== harness
          ) {
            return yield* unavailable("preset-changed");
          }
          if (!saved.value.enabled) return yield* unavailable("disabled");
          if (!(yield* credentials.isConfigured(preset))) return yield* unavailable("missing-key");
          const runtime = yield* probeRuntime();
          if (runtime.reason !== undefined) return yield* unavailable(runtime.reason);
          yield* prepare;
          const grant = yield* gateway
            .acquireGrant({
              instanceId,
              protocol: harness === "codex" ? "responses" : "messages",
              routeIds: routes.map((route) => route.id),
            })
            .pipe(Effect.mapError(() => unavailable("listener-unavailable")));
          return { ...runtime, ...grant };
        }),
      )
      .pipe(Effect.catchTags({ ServerSettingsError: () => unavailable("preset-changed") }));
  });

  const setUpHome = fs
    .makeDirectory(homePath, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(() => unavailable("runtime-missing")));
  const adapterInput = {
    instanceId,
    displayName: entry.displayName,
    enabled: entry.enabled,
    environment: [],
  };
  const adapter =
    harness === "codex"
      ? yield* Codex.createCodexAdapterV2(
          { ...adapterInput, config: codexBase },
          {
            models: Effect.succeed(models),
            gatewayTurnUsage: {
              omitReasoningForModel: (model) => {
                if (model === undefined) return false;
                const route = findGatewayRoute(preset, model);
                return Result.isSuccess(route) && route.success.wire !== "chat-completions";
              },
            },
            resolveRuntime: Effect.gen(function* () {
              const catalogPath = path.join(homePath, "model-catalog.json");
              const writeCatalog = encodeCatalog({
                models: routes.map((route) => ({
                  ...codexTemplate,
                  model_messages: codexModelMessages,
                  slug: route.id,
                  display_name: route.name,
                  description: route.name,
                  context_window: route.contextWindow,
                  max_context_window: route.contextWindow,
                  priority: route.isDefault ? 0 : 1,
                })),
              }).pipe(
                Effect.flatMap((contents) =>
                  writeFileStringAtomically({ filePath: catalogPath, contents }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
                ),
                Effect.mapError(() => unavailable("runtime-missing")),
              );
              const grantScope = yield* Scope.fork(yield* Effect.scope);
              const launch = yield* acquireLaunch(
                setUpHome.pipe(Effect.andThen(writeCatalog)),
              ).pipe(Effect.provideService(Scope.Scope, grantScope));
              const config = {
                ...codexBase,
                binaryPath: launch.binaryPath,
                endpointUrl: `${launch.baseUrl}/v1`,
                endpointCredentialKind: "token",
                endpointCredential: launch.credential,
                launchArgs: [
                  `model_catalog_json=${quoteCatalogPath(catalogPath)}`,
                  "features.api_key_model_discovery=false",
                  'web_search="disabled"',
                  "features.multi_agent=false",
                  "features.multi_agent_v2=false",
                ]
                  .map((value) => `-c ${JSON.stringify(value)}`)
                  .join(" "),
              } satisfies CodexSettings;
              return {
                config,
                environment: yield* mergeProviderProcessEnvironment("codex", config, [], host),
                revision: launch.version,
                gatewayGrant: {
                  revoked: launch.revoked,
                  release: Scope.close(grantScope, Exit.void),
                },
              };
            }),
          },
        )
      : yield* Effect.gen(function* () {
          const runner = yield* Claude.ClaudeAgentSdkQueryRunner;
          const owner = yield* Effect.scope;
          const open = Effect.fn("GatewayProviderInstance.openClaudeQuery")(function* (
            input: Claude.ClaudeAgentSdkQueryOpenInput,
          ) {
            const grantScope = yield* Scope.fork(owner);
            const release = Scope.close(grantScope, Exit.void);
            return yield* Effect.gen(function* () {
              const launch = yield* acquireLaunch(setUpHome);
              const flags = yield* resolveClaudeEndpointFlags(
                {
                  ...claudeBase,
                  endpointUrl: launch.baseUrl,
                  endpointCredentialKind: "token",
                  endpointCredential: launch.credential,
                },
                claudeEnvironment,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              );
              if (flags === undefined || flags.secretEnv === undefined)
                return yield* unavailable("managed-endpoint");
              const baseSettings =
                typeof input.options.settings === "object" ? input.options.settings : {};
              const endpointEnvironment = { ...flags.env, ...claudeGatewaySwitches };
              const publicSettings = {
                ...baseSettings,
                apiKeyHelper: flags.apiKeyHelper,
                env: { ...baseSettings.env, ...endpointEnvironment },
              };
              const redactDiagnostics = endpointDiagnosticRedactor(
                flags.secretEnv.ANTHROPIC_AUTH_TOKEN,
              );
              const session = yield* runner.open({
                ...input,
                gatewayManaged: true,
                ...(redactDiagnostics === undefined ? {} : { redactDiagnostics }),
                options: {
                  ...input.options,
                  pathToClaudeCodeExecutable: launch.binaryPath,
                  settings: publicSettings,
                },
              });
              const close = yield* Effect.cached(session.close.pipe(Effect.ignore));
              yield* Scope.addFinalizer(grantScope, close);
              yield* launch.revoked.pipe(Effect.andThen(close), Effect.forkScoped);
              const applySettings = (settings: Parameters<typeof session.applyFlagSettings>[0]) =>
                session.applyFlagSettings(settings).pipe(
                  Effect.mapError(
                    () =>
                      new Claude.ClaudeAgentSdkQueryRunnerError({
                        method: "applyFlagSettings",
                        cause: "Claude Code did not accept the model gateway connection settings.",
                      }),
                  ),
                  Effect.onError(() => release),
                );
              yield* applySettings({ env: { ...publicSettings.env, ...flags.secretEnv } });
              return {
                ...session,
                messages: session.messages.pipe(
                  Stream.map((message) =>
                    redactDiagnostics !== undefined &&
                    ((message.type === "result" && message.is_error) ||
                      (message.type === "assistant" && message.error !== undefined))
                      ? redactDiagnostics(message)
                      : message,
                  ),
                  Stream.ensuring(release),
                ),
                close: release,
                applyFlagSettings: (settings: Parameters<typeof session.applyFlagSettings>[0]) =>
                  applySettings(
                    settings.env === undefined
                      ? settings
                      : {
                          ...settings,
                          env: { ...settings.env, ...endpointEnvironment, ...flags.secretEnv },
                        },
                  ),
              };
            }).pipe(
              Effect.provideService(Scope.Scope, grantScope),
              Effect.catchTags({
                ProviderSetupError: (error) =>
                  new Claude.ClaudeAgentSdkQueryRunnerError({ method: "open", cause: error }),
              }),
              Effect.onExit((exit) => (Exit.isFailure(exit) ? release : Effect.void)),
            );
          });
          return yield* Claude.createClaudeAdapterV2(
            { ...adapterInput, config: claudeBase },
            {
              resolvedEnvironment: claudeEnvironment,
              modelCatalog: Effect.succeed({
                models: models.map((model) => ({ model, runtime: {}, compatibility: {} })),
              }),
              pinTierModelsToSelected: true,
              suppressProviderReportedCost: true,
              gatewayTurnUsage: {
                omitCacheCreationForModel: (model) => {
                  if (model === undefined) return false;
                  const route = findGatewayRoute(preset, model);
                  return Result.isSuccess(route) && route.success.wire === "chat-completions";
                },
              },
            },
          ).pipe(Effect.provideService(Claude.ClaudeAgentSdkQueryRunner, { ...runner, open }));
        });

  const checkSelection = (selection: ModelSelection) =>
    selection.instanceId === instanceId &&
    Result.isSuccess(findGatewayRoute(preset, selection.model)) &&
    (selection.options?.length ?? 0) === 0
      ? Effect.void
      : Effect.fail(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "The selected model or options are unavailable on this model gateway preset.",
          }),
        );
  const checkTurn = (
    input: ProviderAdapter.ProviderAdapterV2TurnInput | ProviderAdapter.ProviderAdapterV2SteerInput,
  ) =>
    (input.modelSelection === undefined ? Effect.void : checkSelection(input.modelSelection)).pipe(
      Effect.andThen(
        input.message.attachments.some(isImageAttachment)
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "Images are unavailable on model gateway presets.",
              }),
            )
          : Effect.void,
      ),
    );
  const readinessChanges = yield* credentials.subscribeChanges;
  const state = yield* SubscriptionRef.make(yield* snapshotNow());
  const refreshLock = yield* Semaphore.make(1);
  const refresh = refreshLock.withPermit(
    snapshotNow().pipe(Effect.tap((snapshot) => SubscriptionRef.set(state, snapshot))),
  );
  yield* readinessChanges.pipe(
    Stream.filter((vendor) => vendor === preset),
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: defaultProviderContinuationIdentity({ driverKind: driver, instanceId }),
    displayName: entry.displayName,
    enabled: entry.enabled,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null, latestVersion: null }),
      getSnapshot: SubscriptionRef.get(state),
      refresh,
      streamChanges: SubscriptionRef.changes(state).pipe(Stream.drop(1)),
      applyUsageLimits: () => Effect.void,
    },
    contextFiles: harness === "codex" ? CODEX_CONTEXT_FILES : CLAUDE_CONTEXT_FILES,
    contextFilesConfig: { userConfigDir: homePath },
    orchestrationAdapter: {
      ...adapter,
      checksVersionAtHandshake: true,
      openSession: Effect.fn("GatewayProviderInstance.openSession")(function* (input) {
        yield* checkSelection(input.modelSelection);
        const session = yield* adapter.openSession(input);
        const { compactThread: _compactThread, ...base } = session;
        const prepareStartTurn = session.prepareStartTurn;
        return {
          ...base,
          getModelContextWindow: (selection) => {
            const route = findGatewayRoute(preset, selection.model);
            return Result.isSuccess(route) ? route.success.contextWindow : undefined;
          },
          ...(prepareStartTurn === undefined
            ? {}
            : {
                prepareStartTurn: (input) =>
                  checkTurn(input).pipe(Effect.andThen(() => prepareStartTurn(input))),
              }),
          startTurn: (input) => checkTurn(input).pipe(Effect.andThen(session.startTurn(input))),
          steerTurn: (input) => checkTurn(input).pipe(Effect.andThen(session.steerTurn(input))),
          ...(session.applyModelSelection === undefined
            ? {}
            : {
                applyModelSelection: (
                  input: Parameters<NonNullable<typeof session.applyModelSelection>>[0],
                ) =>
                  checkSelection(input.modelSelection).pipe(
                    Effect.andThen(session.applyModelSelection!(input)),
                  ),
              }),
        };
      }),
    },
    textGeneration,
  } satisfies ProviderInstance;
});
