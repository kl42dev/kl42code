import * as HostProcess from "@t3tools/shared/HostProcess";
import { readOmpCapabilityInventory } from "./capabilityInventory.ts";
import { makeRuntimeChangeGuard } from "./runtimeChangeGuard.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveWsOmpMaintenance } from "./wsMaintenance.ts";
import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { OmpSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { ompUsageReader } from "./usage.ts";
import { makeOmpConfiguration } from "./configuration.ts";
import { makeOmpTextGeneration } from "./textGeneration.ts";
import {
  ompStaticCapabilities,
  OmpAdapterV2Driver,
  type OmpAdapterV2DriverEnv,
} from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialOmpProviderSnapshot,
  checkOmpProviderStatus,
  discoverOmpCommandsForCwd,
  enrichOmpSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  mergeProviderInstanceEnvironment,
  withProviderAgentDirectory,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { makeCachedProviderMaintenanceResolution } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodeOmpSettings = Schema.decodeSync(OmpSettings);

const DRIVER_KIND = ProviderDriverKind.make("omp");

export type OmpDriverEnv =
  | OmpAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    capabilityInventoryRead: true,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const OmpDriver: ProviderDriver<OmpSettings, OmpDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OMP",
    supportsMultipleInstances: true,
  },
  usage: ompUsageReader,
  configSchema: OmpSettings,
  defaultConfig: (): OmpSettings => decodeOmpSettings({}),
  getStaticCapabilities: () => ompStaticCapabilities,
  create: Effect.fn("OmpDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const { cwd } = host.paths;
    const processEnv = yield* withProviderAgentDirectory(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
      config.agentDirectory,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stamp = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity = (draft: Parameters<typeof stamp>[0]) =>
      stamp({ ...draft, supportsAgentDirectory: true });

    const runtimeGuard = yield* makeRuntimeChangeGuard();
    const effectiveConfig = { ...config, enabled } satisfies OmpSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveWsOmpMaintenance({
        baseDir: host.paths.baseDir,
        withRuntimeChange: runtimeGuard.change,
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* OmpAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Omp orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeOmpTextGeneration(effectiveConfig, processEnv);

    const checkProvider = checkOmpProviderStatus(effectiveConfig, processEnv, cwd).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OmpSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialOmpProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichOmpSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Omp snapshot.",
            cause,
          }),
      ),
    );

    const configuration = makeOmpConfiguration(effectiveConfig, processEnv);
    const provideSpawner = <A, E>(
      effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>,
    ) =>
      effect.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      machineSkillDiscovery: "neutral-directory",
      capabilityInventoryForCwd: (workspaceCwd) =>
        readOmpCapabilityInventory(workspaceCwd, effectiveConfig.launchArgs).pipe(
          Effect.provideService(Path.Path, pathService),
          Effect.flatMap((configured) =>
            orchestrationAdapter.readCapabilityInventory!(workspaceCwd).pipe(
              Effect.map((projected) => ({
                mcp: projected.mcp.checkedAt === null ? configured.mcp : projected.mcp,
                plugins:
                  projected.plugins.checkedAt === null ? configured.plugins : projected.plugins,
              })),
            ),
          ),
        ),
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverOmpCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Omp workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter: {
        ...orchestrationAdapter,
        openSession: (input) =>
          runtimeGuard.withSession(orchestrationAdapter.openSession(input)).pipe(
            Effect.catchTags({
              ServerProviderUpdateError: (cause) =>
                Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: DRIVER_KIND,
                    detail: cause.reason,
                  }),
                ),
            }),
          ),
      },
      textGeneration,
      ompConfiguration: {
        getSettings: (cwd) => provideSpawner(configuration.getSettings(cwd)),
        setSetting: (input) => provideSpawner(configuration.setSetting(input)),
        getModelRoles: (cwd) => provideSpawner(configuration.getModelRoles(cwd)),
        setModelRole: (input) => provideSpawner(configuration.setModelRole(input)),
      },
    } satisfies ProviderInstance;
  }),
};
