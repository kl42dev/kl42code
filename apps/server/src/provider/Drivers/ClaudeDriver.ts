import {
  isClaudeContextPolicyRouteQualified,
  isolatesClaudeHomeAccount,
  readClaudeEndpointStatus,
  resolveClaudeEndpointFlags,
  usesVendorEndpoint,
} from "../providerEndpointStatus.ts";
import { T3_INSTRUCTION_DRIVERS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { claudeManagedSkillRoots, discoverClaudeCapabilityInventory } from "./ClaudeSkills.ts";
import { ClaudeSettings } from "@t3tools/contracts";
import type { ProviderSnapshot } from "@t3tools/provider-core/server/snapshot";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createClaudeAdapterV2,
  claudeStaticCapabilities,
  claudeThreadContextPolicyCapabilityFor,
  type ClaudeContextPolicyQualification,
  readClaudeLaunchArgSettings,
  type ClaudeAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeEndpointFlagSettings } from "../providerProcessEnvironment.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import { makeClaudeScopedLimitNames } from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { DriverContextFilesDeclaration } from "@t3tools/provider-core/server/contextFiles";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { makeClaudeAuth } from "../ClaudeAuth.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = T3_INSTRUCTION_DRIVERS.claudeAgent;
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

const withoutUsage = (capabilities: ClaudeCapabilitiesProbe): ClaudeCapabilitiesProbe => {
  const result = { ...capabilities };
  delete result.usage;
  return result;
};

export type ClaudeDriverEnv =
  | ClaudeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const CLAUDE_CONTEXT_FILES: DriverContextFilesDeclaration = {
  // SDK memory exclusions and per-turn attachment policy can affect every candidate.
  status: "partial",
  defaultUserConfigDir: ".claude",
  rules: [
    {
      scope: "user",
      base: "config-dir",
      pattern: { kind: "file", relativePath: "CLAUDE.md" },
      applicability: "conditional",
    },
    {
      scope: "ancestors",
      pattern: { kind: "file", relativePath: "CLAUDE.md" },
      applicability: "conditional",
    },
    {
      scope: "ancestors",
      pattern: {
        kind: "directory-glob",
        directory: ".claude/rules",
        extensions: [".md"],
        recursive: true,
      },
      applicability: "conditional",
    },
  ],
  precedence: "unknown",
  sizeLimit: { kind: "unknown" },
};

export type VerifiedClaudeContextPolicy = Omit<ClaudeContextPolicyQualification, "route">;

// Populate only after the installed-version gate proves the actual trigger, reserve, and reset.
const verifiedClaudeContextPolicies: ReadonlyArray<VerifiedClaudeContextPolicy> = [];

export function qualifyClaudeContextPolicy(
  snapshot: ProviderSnapshot,
  verified: ReadonlyArray<VerifiedClaudeContextPolicy> = verifiedClaudeContextPolicies,
): ClaudeContextPolicyQualification | undefined {
  const cliVersion = snapshot.version;
  const route = snapshot.contextPolicyRoute;
  if (
    !snapshot.enabled ||
    !snapshot.installed ||
    snapshot.status !== "ready" ||
    cliVersion === null ||
    route === undefined ||
    route.normalizedEndpoint === null
  )
    return undefined;
  const match = verified.find(
    (row) =>
      row.cliVersion === cliVersion &&
      isClaudeContextPolicyRouteQualified({
        route,
        expectedEndpoint: row.endpoint,
        requireFirstPartyApiProvider: true,
      }),
  );
  return match === undefined ? undefined : { ...match, route };
}

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  contextFiles: CLAUDE_CONTEXT_FILES,
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  getStaticCapabilities: () => claudeStaticCapabilities,
  assessNativeThreadContextPolicy: ({ snapshot }) => {
    const qualification = qualifyClaudeContextPolicy(snapshot);
    return qualification === undefined
      ? undefined
      : claudeThreadContextPolicyCapabilityFor(qualification);
  },
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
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
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const processEnv = yield* mergeClaudeProcessEnvironment(
      config,
      environment,
      yield* HostProcess.Environment,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(effectiveConfig, processEnv);
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() || processEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    );
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      effectiveConfig.homePath.trim().length > 0 ||
      processEnv.CLAUDE_CONFIG_DIR !== (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const orchestrationAdapter = yield* createClaudeAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      },
      {
        scopedLimitNames,
        inventoryIdentity: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((provider) =>
            JSON.stringify([provider.auth, provider.runtimePaths, provider.continuation]),
          ),
        ),
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
        modelCatalog,
        routeModelCatalog: modelRoutes.route,
        libraryCliVersion: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((provider) => provider.version),
        ),
        contextPolicyQualification: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map(qualifyClaudeContextPolicy),
        ),
        recheckContextPolicyApiProvider: (cwd, launch) =>
          probeClaudeCapabilities(
            effectiveConfig,
            launch?.environment ?? processEnv,
            cwd ?? undefined,
            false,
            launch === undefined
              ? undefined
              : {
                  launchSettings: launch.launchSettings,
                  providerFlagSettings: launch.providerFlagSettings,
                },
          ).pipe(
            Effect.map((capabilities) => capabilities.apiProvider),
            Effect.orElseSucceed(() => undefined),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Claude orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      modelRoutes.route,
    );

    // Per-instance capabilities cache: keyed on binary + resolved HOME so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(effectiveConfig, processEnv, stateDir).pipe(
          Effect.flatMap((capabilities) =>
            (capabilities.isolatesHomeAccount
              ? Effect.undefined
              : ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath)
            ).pipe(
              Effect.map((workspaceId) => ({
                _tag: "fresh" as const,
                capabilities:
                  workspaceId === undefined ? capabilities : { ...capabilities, workspaceId },
              })),
            ),
          ),
          Effect.tap(({ capabilities }) =>
            Ref.set(
              lastGoodCapabilities,
              capabilities.isolatesHomeAccount ? undefined : capabilities,
            ).pipe(Effect.andThen(modelRoutes.record(capabilities.models ?? []))),
          ),
          Effect.ensuring(modelRoutes.settle),
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                Effect.gen(function* () {
                  if (!capabilities) return yield* error;
                  const endpoint = yield* resolveClaudeEndpointFlags(effectiveConfig, processEnv);
                  if (isolatesClaudeHomeAccount(endpoint)) return yield* error;
                  const workspaceId =
                    yield* ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath);
                  if (workspaceId !== capabilities.workspaceId) return yield* error;
                  return { _tag: "fallback" as const, capabilities: withoutUsage(capabilities) };
                }),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          // Only fresh usage earns the TTL; failures, fallbacks and usage-less probes retry.
          Exit.isSuccess(exit) &&
          exit.value._tag === "fresh" &&
          exit.value.capabilities.usage !== undefined
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      effectiveConfig,
      stateDir,
      processEnv,
    );
    const resolveCapabilities = Cache.get(capabilitiesProbeCache, capabilitiesCacheKey).pipe(
      Effect.map((result) => result.capabilities),
    );

    const endpointStatus = Effect.gen(function* () {
      const launchSettings = yield* readClaudeLaunchArgSettings({
        settings: effectiveConfig,
        cwd: stateDir,
        fileSystem,
        path,
      }).pipe(Effect.orElseSucceed(() => undefined));
      return yield* readClaudeEndpointStatus(
        effectiveConfig,
        processEnv,
        environment,
        launchSettings?.env?.ANTHROPIC_BASE_URL,
        stateDir,
      );
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const stampEndpoint = (draft: Parameters<typeof stampIdentity>[0]) =>
      endpointStatus.pipe(
        Effect.map((status) => ({
          ...stampIdentity({ ...draft, endpointStatus: status }),
          setup: {
            canAuthenticate: usesVendorEndpoint(status),
            canInstall: false,
            documentationUrl: "https://code.claude.com/docs/en/setup",
          },
        })),
      );

    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            checkClaudeProviderStatus(
              effectiveConfig,
              () => resolveCapabilities,
              processEnv,
              stateDir,
              catalog,
              scopedLimitNames,
              (version) =>
                ClaudeResetCredits.readClaudeResetCredits(configDir, version).pipe(
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                ),
            ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.flatMap(stampEndpoint),
        ),
      ),
      // Disabled, failed version checks and interruption never reach the probe.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            makePendingClaudeProvider(settings.provider, catalog, processEnv),
          ),
          Effect.flatMap(stampEndpoint),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      checkProvider,
      invalidateUsageCache: Cache.invalidateAll(capabilitiesProbeCache),
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap((enrichedSnapshot) =>
            modelCatalog.pipe(
              Effect.map((catalog) =>
                scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
              ),
            ),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    // An instance with its own endpoint does not use the account login.
    const auth =
      claudeEndpointFlagSettings(effectiveConfig) === undefined
        ? yield* makeClaudeAuth({
            instanceId,
            credentialKey: continuationGroupKey,
            binaryPath: effectiveConfig.binaryPath,
            environment: yield* makeClaudeEnvironment(effectiveConfig, processEnv),
            onChanged: Cache.invalidateAll(capabilitiesProbeCache).pipe(
              Effect.andThen(snapshot.refresh),
              Effect.ignore,
            ),
          })
        : undefined;

    // Same rules as Codex: serialised on the config directory that holds the
    // login, one request id kept until Claude answers (a cooldown or rate
    // limit is an answer), then a re-probe.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = Effect.fn(
      "ClaudeDriver.consumeResetCredit",
    )(
      function* (creditId) {
        const current = yield* snapshot.getSnapshot;
        const credits = current.usageLimits?.resetCredits;
        const grantId =
          creditId === undefined
            ? credits?.nextCreditId
            : credits?.options?.some((option) => option.creditId === creditId)
              ? creditId
              : undefined;
        if (!grantId || !current.version) return "noCredit" as const;
        const version = current.version;
        return yield* resetCreditCoordinator.redeem(
          configDir,
          (requestId) =>
            ClaudeResetCredits.consumeClaudeResetCredit({
              configDir,
              accountConfigPath,
              version,
              grantId,
              requestId,
            }),
          ClaudeResetCredits.isSettledClaudeResetCreditFailure,
        );
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail:
              cause._tag === "ClaudeResetCreditError"
                ? cause.message
                : "Claude could not redeem the reset.",
            cause,
          }),
      ),
      Effect.tap((outcome) =>
        ResetCreditCoordinator.refreshAfterRedemption({
          outcome,
          getSnapshot: snapshot.getSnapshot,
          refresh: Cache.invalidateAll(capabilitiesProbeCache).pipe(
            Effect.andThen(snapshot.refresh),
          ),
        }).pipe(
          Effect.filterOrFail(
            (confirmed) => confirmed,
            () =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
              }),
          ),
        ),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: Cache.invalidateAll(capabilitiesProbeCache),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      managedSkillRoots: (cwd) =>
        claudeManagedSkillRoots(effectiveConfig, cwd, processEnv).pipe(
          Effect.provideService(Path.Path, path),
        ),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeClaudeWorkspaceSnapshot(effectiveConfig, machineSnapshot, cwd, processEnv),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      capabilityInventoryForCwd: (cwd: string) =>
        discoverClaudeCapabilityInventory(effectiveConfig, cwd, processEnv).pipe(
          Effect.provideService(Path.Path, path),
          Effect.flatMap((configured) =>
            orchestrationAdapter.readCapabilityInventory!(cwd).pipe(
              Effect.map((observed) => ({
                mcp: observed.mcp.checkedAt === null ? configured.mcp : observed.mcp,
                plugins:
                  observed.plugins.checkedAt === null ? configured.plugins : observed.plugins,
              })),
            ),
          ),
        ),
      contextFilesConfig: { userConfigDir: configDir },
      orchestrationAdapter,
      textGeneration,
      consumeResetCredit,
      ...(auth && { auth }),
    } satisfies ProviderInstance;
  }),
};
