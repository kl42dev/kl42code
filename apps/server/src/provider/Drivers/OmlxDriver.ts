import {
  OmlxSettings,
  ProviderDriverKind,
  type ResolvedProviderInstanceEnvironment,
  settingsSecretLiteral,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Cause from "effect/Cause";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../../config.ts";
import {
  createClaudeAdapterV2,
  type ClaudeAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { generateOmlxText, normalizeOmlxServerUrl } from "../OmlxClient.ts";
import {
  checkOmlxProviderStatus,
  makePendingOmlxProvider,
  probeOmlxWorkspaceSnapshot,
  toClaudeSettingsView,
} from "../OmlxProvider.ts";

const decodeOmlxSettings = Schema.decodeSync(OmlxSettings);
const OMLX_DRIVER_KIND = ProviderDriverKind.make("omlx");
const EMPTY_CLAUDE_CATALOG = Effect.succeed({ models: [] });

// Ambient Anthropic / cloud-backend credentials must never leak into an oMLX instance.
const AMBIENT_CLOUD_VARIABLES: ReadonlyArray<string> = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
];

function withoutAmbientCloudCredentials(hostEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = { ...hostEnvironment };
  for (const name of AMBIENT_CLOUD_VARIABLES) {
    delete sanitized[name];
  }
  return sanitized;
}

export const buildOmlxClaudeEnvironment = Effect.fn("OmlxDriver.buildOmlxClaudeEnvironment")(
  function* (input: {
    readonly config: OmlxSettings;
    readonly instanceEnvironment: ResolvedProviderInstanceEnvironment | undefined;
    readonly hostEnvironment: NodeJS.ProcessEnv;
    readonly resolvedApiKey: string;
  }) {
    const claudeView = toClaudeSettingsView(input.config);
    const merged = yield* mergeClaudeProcessEnvironment(
      claudeView,
      input.instanceEnvironment,
      withoutAmbientCloudCredentials(input.hostEnvironment),
    );
    const withHome = yield* makeClaudeEnvironment(claudeView, merged);
    const explicitNames = new Set(
      (input.instanceEnvironment ?? []).map((variable) => variable.name),
    );
    const normalizedUrl = normalizeOmlxServerUrl(input.config.serverUrl);
    const next: NodeJS.ProcessEnv = { ...withHome };

    if (!explicitNames.has("ANTHROPIC_BASE_URL") && normalizedUrl !== null) {
      next.ANTHROPIC_BASE_URL = normalizedUrl.baseUrl;
    }
    if (!explicitNames.has("ANTHROPIC_AUTH_TOKEN") && !explicitNames.has("ANTHROPIC_API_KEY")) {
      next.ANTHROPIC_AUTH_TOKEN = input.resolvedApiKey.trim() || "omlx";
    }
    if (!explicitNames.has("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")) {
      next.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    }
    return next;
  },
);

export type OmlxDriverEnv =
  | ClaudeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const OmlxDriver: ProviderDriver<OmlxSettings, OmlxDriverEnv> = {
  driverKind: OMLX_DRIVER_KIND,
  metadata: {
    displayName: "oMLX",
    supportsMultipleInstances: true,
  },
  configSchema: OmlxSettings,
  defaultConfig: (): OmlxSettings => decodeOmlxSettings({}),
  create: Effect.fn("OmlxDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;

    const resolvedApiKey = settingsSecretLiteral(config.apiKey).trim();
    const effectiveConfig: OmlxSettings = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDir),
    };
    const claudeEnvironment = yield* buildOmlxClaudeEnvironment({
      config: effectiveConfig,
      instanceEnvironment: environment,
      hostEnvironment,
      resolvedApiKey,
    });

    const normalizedUrl = normalizeOmlxServerUrl(effectiveConfig.serverUrl);
    const configDir = yield* resolveClaudeHomePath(
      toClaudeSettingsView(effectiveConfig),
      claudeEnvironment,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: OMLX_DRIVER_KIND,
      instanceId,
    });
    const continuationGroupKey = `omlx:${normalizedUrl?.baseUrl ?? effectiveConfig.serverUrl}:home:${configDir}`;
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: OMLX_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));

    const orchestrationAdapter = yield* createClaudeAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: toClaudeSettingsView(effectiveConfig),
      },
      {
        driver: OMLX_DRIVER_KIND,
        resolvedEnvironment: claudeEnvironment,
        modelCatalog: EMPTY_CLAUDE_CATALOG,
        pinTierModelsToSelected: true,
        onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OMLX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build oMLX orchestration adapter.",
            cause,
          }),
      ),
    );

    const checkProvider = checkOmlxProviderStatus(
      effectiveConfig,
      resolvedApiKey,
      claudeEnvironment,
      stateDir,
    ).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const maintenanceCapabilities = makeManualOnlyProviderMaintenanceCapabilities({
      provider: OMLX_DRIVER_KIND,
      packageName: null,
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OmlxSettings>>({
      resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingOmlxProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OMLX_DRIVER_KIND,
            instanceId,
            detail: `Failed to build oMLX snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const textGenerationRunner: TextGenerationOperations.Runner = Effect.fn(
      "OmlxDriver.textGenerationRunner",
    )(function* (request) {
      if (normalizedUrl === null) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "Invalid oMLX Server URL. Check Settings → Providers → oMLX.",
        });
      }
      let model = request.modelSelection.model.trim();
      if (model.length === 0 || model === "default") {
        const current = yield* snapshot.getSnapshot;
        model =
          current.models.find((entry) => entry.isDefault && !entry.isCustom)?.slug ??
          current.models[0]?.slug ??
          "";
      }
      if (model.length === 0) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "No oMLX model is available for text generation. Refresh oMLX models first.",
        });
      }
      const text = yield* generateOmlxText({
        connection: { baseUrl: normalizedUrl.baseUrl, apiKey: resolvedApiKey },
        model,
        prompt: request.prompt,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: request.operation,
              detail: cause.detail,
              cause,
            }),
        ),
      );
      return yield* TextGenerationOperations.decodeJsonReply(request, displayName ?? "oMLX", text);
    });

    const textGeneration = TextGenerationOperations.fromRunner(
      "OmlxTextGeneration",
      TextGenerationOperations.withoutInvestigation(displayName ?? "oMLX", textGenerationRunner),
    );

    return {
      instanceId,
      driverKind: OMLX_DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeOmlxWorkspaceSnapshot(effectiveConfig, machineSnapshot, cwd, claudeEnvironment),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
