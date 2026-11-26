import { isModelGatewayInstanceId } from "@t3tools/contracts";
import type { ProviderThreadToolsFacts } from "@t3tools/provider-core/server/ProviderAdapter";
import { unknownCapabilityInventory } from "@t3tools/provider-core/server/capabilityInventory";
import {
  activePromptCatalogCopyScope,
  defaultInstanceIdForDriver,
  isProviderSkillListPending,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
  type ProviderCapabilityInventory,
  type SecretReference,
  type ServerProvider,
  type ServerProviderUpdateState,
  type ServerProviderWorkspaceSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { sameProviderEndpoint } from "@t3tools/provider-core/server/snapshotProbe";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ServerConfig from "../config.ts";
import { refreshWindowsPath } from "../os-jank.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import type { ProviderSnapshot } from "@t3tools/provider-core/server/snapshot";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
  latestProviderVersionCacheKeys,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderSnapshotSource } from "./builtInProviderCatalog.ts";
import * as PiDurableHostLifecycle from "./PiDurableHostLifecycle.ts";
import { PI_DURABLE_DRIVER } from "@t3tools/provider-pi-durable/server";
import { buildUnavailableProviderSnapshot } from "./unavailableProviderSnapshot.ts";

export type ProviderMaintenanceActionKind = "update";

/**
 * `current`: the held list was read by the last scan. `stale`: a later scan failed, so the held
 * list is older. `scanning`: a scan is running. `failed`: the last scan failed and nothing is held.
 * `missing`: nothing held and no scan ran. `unsupported`: the driver has no folder discovery.
 */
export type WorkspaceSkillInventory =
  | { readonly outcome: "unsupported" }
  | {
      readonly outcome: "current" | "stale" | "scanning" | "failed" | "missing";
      readonly snapshot: ServerProviderWorkspaceSnapshot | undefined;
      readonly machineSkills?: ServerProvider["skills"];
      readonly retryAfterMs?: number;
    };

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refresh: (
      provider?: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Starts or joins discovery when the machine catalog has no completed skill read. */
    readonly refreshMachineSkills: (
      instanceId: ProviderInstanceId,
      refresh: boolean,
      checkSettling?: boolean,
    ) => Effect.Effect<void>;

    /** Re-reads secret-backed environments first, so a fixed secret applies without a restart. */
    readonly reloadSecretsAndRefresh: (
      instanceId?: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Rebuilds and refreshes only the instances that read a secret, with the value the caller just read. */
    readonly applySecretAndRefresh: (
      reference: SecretReference,
      value: string,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Only refreshed instances can verify an update; the published list still includes every row. */
    readonly refreshAfterUpdate: (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refreshWorkspaceSnapshot: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      /** Directory the driver scans; the snapshot stays keyed by `cwd`. Defaults to `cwd`. */
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      /** Reuse a completed skill list even while commands or models are pending. */
      readonly skillsOnly?: true;
      /** A preview may read the held skills without advancing the manager's settling checks. */
      readonly checkSettling?: boolean;
      /**
       * With `fresh`, leaves other instances' lists for the folder alone: for an explicit reread of
       * every instance, not a change to the folder's files.
       */
      readonly keepOtherInstances?: boolean;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** How current an instance's skill list for a folder (or machine, when `cwd` is null) is, apart from its models and commands. */
    readonly workspaceSkillInventory: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly scanCwd?: string;
    }) => Effect.Effect<WorkspaceSkillInventory>;

    /**
     * Drops every folder catalog of these instances and tells their clients to fetch again, for a
     * change to a skill folder outside any one checkout, such as a personal folder they read.
     */
    readonly invalidateWorkspaceCatalogs: (
      instanceIds: ReadonlySet<ProviderInstanceId>,
    ) => Effect.Effect<void>;

    /** Instances whose driver reports this real skills folder among its personal ones. */
    readonly personalSkillReaders: (
      skillsFolder: string,
    ) => Effect.Effect<ReadonlySet<ProviderInstanceId>>;

    readonly peekThreadToolsProvider: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly configuredCwd?: string | undefined;
      readonly threadId: ThreadId;
    }) => Effect.Effect<
      | {
          readonly driver: ProviderDriverKind;
          readonly backgroundWait?: boolean | undefined;
          readonly configured?: ProviderThreadToolsFacts | undefined;
        }
      | undefined
    >;
    readonly readCapabilityInventory: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
    }) => Effect.Effect<ProviderCapabilityInventory | null>;

    /**
     * Drop T3-owned model caches before an explicit model refresh. Pass the
     * target of the refresh that follows. Background and ordinary refreshes
     * keep their cache timers and must not call this.
     */
    readonly invalidateModelCaches: (input: {
      readonly instanceId?: ProviderInstanceId | undefined;
      readonly cwd?: string | undefined;
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<void>;

    /**
     * For an opened model picker: refetch a model manifest older than a few
     * minutes. When it changed, recheck latest CLI versions and probe providers.
     */
    readonly refreshModelCatalog: Effect.Effect<void>;

    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;

    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
  }
>()("t3/provider/ProviderRegistry") {}

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ProviderSnapshot>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER = 16;

// In the cold web run, forced Codex reads stayed short until roughly three minutes after startup.
const SKILL_CATALOG_SETTLE_MS = 195_000;
const SKILL_CATALOG_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000] as const;

interface SettlingSkillCatalog {
  readonly scanCwd: string | null;
  readonly startedAt: number;
  readonly retryAt: number;
}

function nextSkillCatalogRetry(startedAt: number, checkedAt: number): number {
  let next = startedAt;
  for (const step of SKILL_CATALOG_BACKOFF_MS) {
    next += step;
    if (next > checkedAt) return next;
  }
  return Math.min(checkedAt + SKILL_CATALOG_BACKOFF_MS[3], startedAt + SKILL_CATALOG_SETTLE_MS);
}

const workspaceScanSource = Symbol("workspaceScanSource");
const workspaceSkillsSettleAt = Symbol("workspaceSkillsSettleAt");
type WorkspaceSnapshotWithSource = ServerProviderWorkspaceSnapshot & {
  readonly [workspaceScanSource]?: string;
  readonly [workspaceSkillsSettleAt]?: number;
};

export function workspaceSnapshotScanDirectory(snapshot: WorkspaceSnapshotWithSource): string {
  return snapshot[workspaceScanSource] ?? snapshot.cwd;
}

export function workspaceSnapshotSkillsSettleAt(
  snapshot: WorkspaceSnapshotWithSource | undefined,
): number | undefined {
  return snapshot?.[workspaceSkillsSettleAt];
}

interface WorkspaceRefresh {
  readonly scanCwd: string | null;
  readonly completion: Deferred.Deferred<void>;
}

/**
 * Clients compare this marker for equality, so each stamp must differ from the last, even within
 * one clock millisecond.
 */
function stampWorkspaceRescan(provider: ServerProvider, at: string): ServerProvider {
  const previous = provider.workspaceRescannedAt;
  const atMs = Date.parse(at);
  const previousMs = previous === undefined ? Number.NaN : Date.parse(previous);
  return {
    ...provider,
    workspaceRescannedAt:
      atMs > previousMs || Number.isNaN(previousMs)
        ? at
        : DateTime.formatIso(DateTime.makeUnsafe(previousMs + 1)),
  };
}

function dropProviderWorkspaceSnapshot(provider: ServerProvider, cwd: string): ServerProvider {
  return provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
    ? {
        ...provider,
        workspaceSnapshots: provider.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd),
      }
    : provider;
}

function makeWorkspaceSnapshot(
  previousSnapshot: ServerProviderWorkspaceSnapshot | undefined,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
  scanCwd = cwd,
  skillsSettleAt?: number,
): WorkspaceSnapshotWithSource {
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const models = scopedSnapshot.workspaceModelsPending
    ? previousSnapshot?.models
    : scopedSnapshot.workspaceModels;
  const previousSkills =
    previousSnapshot &&
    !isProviderSkillListPending(previousSnapshot) &&
    workspaceSnapshotScanDirectory(previousSnapshot) === scanCwd
      ? previousSnapshot.skills
      : undefined;
  return {
    cwd,
    ...(scanCwd === cwd ? {} : { [workspaceScanSource]: scanCwd }),
    ...(skillsSettleAt === undefined ? {} : { [workspaceSkillsSettleAt]: skillsSettleAt }),
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.workspaceSkillsUnread
      ? (previousSkills ?? scopedSnapshot.skills)
      : scopedSnapshot.skills,
    ...(scopedSnapshot.workspaceSkillsUnread && previousSkills === undefined
      ? { skillsPending: true as const }
      : {}),
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  };
}

export function upsertProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
  scanCwd = cwd,
  skillsSettleAt?: number,
): ServerProvider {
  const previousSnapshot = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const workspaceSnapshot = makeWorkspaceSnapshot(
    previousSnapshot,
    cwd,
    scopedSnapshot,
    scanCwd,
    skillsSettleAt,
  );
  return {
    ...provider,
    workspaceSnapshots: [
      ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      { ...workspaceSnapshot, skillsObservedInWorkspace: true as const },
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER),
  };
}

const shouldRetainMissingProviderModels = (provider: ServerProvider): boolean => {
  if (provider.driver === ProviderDriverKind.make("pi")) {
    // Pi auth becomes known only after inventory discovery: empty means unauthenticated; failed/interactive discovery preserves unknown auth and cached models.
    return !(
      provider.installed &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth.status !== "unknown"
    );
  }

  if (provider.driver === ProviderDriverKind.make("acpRegistry")) {
    // Only completed ACP discovery provides nativeSessions and inventory; placeholder probes cannot establish auth for agents without sign-in.
    return !(
      provider.installed &&
      provider.status === "ready" &&
      provider.nativeSessions !== undefined
    );
  }

  if (provider.driver === ProviderDriverKind.make("kiro")) {
    // Kiro is ready once `whoami` confirms the account, even when `--list-models` failed and
    // the snapshot fell back to the built-in list.
    return true;
  }

  if (provider.driver === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code keeps one gateway model cache per Claude home, for one base URL at a time, so a
    // ready probe can omit this instance's gateway models after another instance or a terminal
    // `claude` on a different gateway rewrote that cache.
    return true;
  }

  const isAntigravity = provider.driver === ProviderDriverKind.make("antigravity");
  const isCodex = provider.driver === ProviderDriverKind.make("codex");
  const isOpenCode = provider.driver === ProviderDriverKind.make("opencode");
  if (!isAntigravity && !isCodex && !isOpenCode) {
    // Any other driver must report ready only after a completed model listing, or opt out above:
    // a ready list is authoritative, and warning/error probes keep the old models.
    return !(provider.installed && provider.status === "ready");
  }

  if (
    (isAntigravity || isCodex) &&
    (!provider.enabled || provider.auth.status === "unauthenticated")
  ) {
    return false;
  }

  // Antigravity's local health check does not authenticate or discover models.
  const isPendingAntigravityAuthentication =
    isAntigravity && provider.status === "warning" && provider.auth.status === "unknown";
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    provider.installed &&
    (provider.status === "error" || ((isCodex || isOpenCode) && provider.status === "warning"));
  return isPendingAntigravityAuthentication || isPendingInitialProbe || isIncompleteInstalledProbe;
};

const shouldRetainMissingOpenCodeMetadata = (provider: ServerProvider): boolean =>
  provider.driver === ProviderDriverKind.make("opencode") &&
  shouldRetainMissingProviderModels(provider);

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const shouldRetainMissingModels = shouldRetainMissingProviderModels(provider);
  const updateRequiredSlugs = new Set(provider.updateRequiredModels?.map((model) => model.slug));
  const unavailableSubProviders = new Set(
    provider.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [] : [subProvider.name],
    ),
  );
  const retainablePreviousModels = previousModels.filter(
    (model) =>
      !model.isCustom &&
      !updateRequiredSlugs.has(model.slug) &&
      !unavailableSubProviders.has(model.subProvider ?? ""),
  );

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = new Map(previousModels.map((model) => [model.slug, model] as const));
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel || hasModelCapabilities(model) || !hasModelCapabilities(previousModel)) {
      return model;
    }
    return {
      ...model,
      capabilities: previousModel.capabilities,
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainablePreviousModels.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

/** Antigravity health checks only initialize; preserve previously verified Google auth across restarts. */
const carrySavedAntigravityAccount = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): Pick<ServerProvider, "auth" | "status"> | undefined => {
  const antigravity = ProviderDriverKind.make("antigravity");
  if (
    nextProvider.driver !== antigravity ||
    previousProvider.driver !== antigravity ||
    !nextProvider.enabled ||
    nextProvider.auth.status !== "unknown" ||
    previousProvider.auth.status !== "authenticated" ||
    (nextProvider.auth.type !== undefined &&
      nextProvider.auth.type !== previousProvider.auth.type) ||
    (!nextProvider.installed && nextProvider.status !== "warning")
  ) {
    return undefined;
  }
  const status =
    nextProvider.installed && nextProvider.status === "warning" ? "ready" : nextProvider.status;
  return { auth: previousProvider.auth, status };
};

/** One failed check after a ready one is often transient, so its retained catalog stays offered. */
const retainsReadyCatalog = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  status: ServerProvider["status"],
  models: ServerProvider["models"],
): boolean =>
  nextProvider.enabled &&
  nextProvider.installed &&
  (status === "error" || status === "warning") &&
  nextProvider.auth.status !== "unauthenticated" &&
  models.length > 0 &&
  (previousProvider.status === "ready" ||
    // Usage and metadata updates republish the same check.
    (previousProvider.modelsRetained === true &&
      previousProvider.checkedAt === nextProvider.checkedAt));

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
): ServerProvider => {
  if (
    !previousProvider ||
    isModelGatewayInstanceId(nextProvider.instanceId) ||
    !sameProviderEndpoint(previousProvider.endpointStatus, nextProvider.endpointStatus)
  ) {
    return nextProvider;
  }
  const savedAccount = carrySavedAntigravityAccount(previousProvider, nextProvider);
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextProvider;
  const models = mergeProviderModels(nextProvider, previousProvider.models, nextProvider.models);
  // Folder catalogs were compared with the old machine catalog, so every folder rescans. Folder
  // skill lists include the machine's, so a changed one (a personal skill added) drops them.
  const previousWorkspaceSnapshots = !Equal.equals(nextProvider.skills, previousProvider.skills)
    ? undefined
    : Equal.equals(models, previousProvider.models)
      ? previousProvider.workspaceSnapshots
      : previousProvider.workspaceSnapshots?.map((snapshot) => ({
          ...snapshot,
          modelsPending: true,
        }));
  const nextWorkspaceSnapshots = nextProvider.workspaceSnapshots;
  // A provider reports only folders its own sessions saw, so registry scans of other folders stay.
  const workspaceSnapshots =
    nextWorkspaceSnapshots === undefined ||
    !nextProvider.enabled ||
    nextProvider.auth.status === "unauthenticated" ||
    (!nextProvider.installed && nextProvider.status === "error")
      ? (nextWorkspaceSnapshots ?? previousWorkspaceSnapshots)
      : [
          ...(previousWorkspaceSnapshots ?? []).filter(
            ({ cwd }) => !nextWorkspaceSnapshots.some((snapshot) => snapshot.cwd === cwd),
          ),
          ...nextWorkspaceSnapshots,
        ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER);
  return {
    ...(savedAccount?.status === "ready" ? nextWithoutMessage : nextProvider),
    ...savedAccount,
    models,
    ...(retainsReadyCatalog(
      previousProvider,
      nextProvider,
      savedAccount?.status ?? nextProvider.status,
      models,
    )
      ? { modelsRetained: true }
      : {}),
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
    ...(nextProvider.workspaceRescannedAt === undefined &&
    previousProvider.workspaceRescannedAt !== undefined
      ? { workspaceRescannedAt: previousProvider.workspaceRescannedAt }
      : {}),
    ...(shouldRetainMissingOpenCodeMetadata(nextProvider)
      ? {
          slashCommands:
            nextProvider.slashCommands.length === 0
              ? previousProvider.slashCommands
              : nextProvider.slashCommands,
          skills: nextProvider.skills.length === 0 ? previousProvider.skills : nextProvider.skills,
        }
      : {}),
  };
};

const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = <A extends ServerProvider>(
  source: ProviderSnapshotSource,
  snapshot: A,
): Effect.Effect<A> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

const withoutSkillReadStatus = ({
  skillsUnread: _skillsUnread,
  skillsPending: _skillsPending,
  contextPolicyRoute: _contextPolicyRoute,
  ...provider
}: ProviderSnapshot) => provider;

// Rebuilt instances have new PubSubs; capture their fresh closures instead of a closed source.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
});

export const layer = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const instanceRegistryMutator =
      yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostLifecycle = Option.getOrUndefined(
      yield* Effect.serviceOption(PiDurableHostLifecycle.PiDurableHostLifecycle),
    );
    if (hostLifecycle !== undefined) yield* hostLifecycle.discover;

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, withoutSkillReadStatus(provider));
    }
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingBootInstances = new Set<ProviderInstance>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingBootInstances.add(instance);
      }
    }

    const bootProviders = yield* Effect.forEach(
      bootSources,
      (source, index) =>
        Effect.gen(function* () {
          if (isModelGatewayInstanceId(source.instanceId) || source.driverKind === "piDurable")
            return undefined;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          // A completed check is seeded by the boot upsert instead, which persists it.
          const placeholder = awaitingBootInstances.has(bootInstances[index]!)
            ? fallbackProvider
            : undefined;
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.succeed(placeholder);
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(placeholder));
              }
              return Effect.succeed(hydrateCachedProvider(correlation));
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const initialManifest = yield* manifestService.current;
    const classifyCompatibility = (
      provider: ServerProvider,
      manifest: ModelManifest.ModelManifestData,
    ) =>
      isModelGatewayInstanceId(provider.instanceId)
        ? provider
        : applyProviderCompatibility(
            provider,
            manifest.compatibility,
            ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          );
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      bootProviders.map((provider) => classifyCompatibility(provider, initialManifest)),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<ProviderInstance, ReadonlyMap<string | null, WorkspaceRefresh>>
    >(new Map());
    // A machine read shares scan coordination, but its inventory is never a project's snapshot.
    const machineSkillSnapshots = new WeakMap<ProviderInstance, WorkspaceSnapshotWithSource>();
    const neutralSkillDirectory = yield* Effect.cached(
      fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-machine-skills-" })
        .pipe(Effect.flatMap(fileSystem.realPath), Scope.provide(serviceScope)),
    );
    // Machine refreshes and their failures belong to the current driver object, even across a rebuild.
    const machineRefreshes = new WeakMap<ProviderInstance, Deferred.Deferred<void>>();
    const machineSkillFailures = new WeakSet<ProviderInstance>();
    const pendingMachineSkills = new WeakSet<ProviderInstance>();
    const workspaceScanFailuresRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const settlingSkillCatalogs = new WeakMap<
      ProviderInstance,
      Map<string | null, SettlingSkillCatalog>
    >();
    const settlingFor = (
      instance: ProviderInstance,
      cwd: string | null,
      scanCwd: string | null,
    ) => {
      const settling = settlingSkillCatalogs.get(instance)?.get(cwd);
      return settling?.scanCwd === scanCwd ? settling : undefined;
    };
    const setSkillCatalogSettling = (
      instance: ProviderInstance,
      cwd: string | null,
      scanCwd: string | null,
      checkedAt: number,
      snapshot: ProviderWorkspaceSnapshot | undefined,
    ) => {
      const catalogs = settlingSkillCatalogs.get(instance);
      const previous = settlingFor(instance, cwd, scanCwd);
      const startedAt =
        snapshot?.workspaceSkillDiscoveryStartedAt ??
        (snapshot?.workspaceSkillsUnread
          ? (previous?.startedAt ?? checkedAt)
          : snapshot === undefined
            ? previous?.startedAt
            : undefined);
      catalogs?.delete(cwd);
      if (startedAt === undefined || checkedAt >= startedAt + SKILL_CATALOG_SETTLE_MS) {
        return undefined;
      }
      const updated = catalogs ?? new Map<string | null, SettlingSkillCatalog>();
      const settling = { scanCwd, startedAt, retryAt: nextSkillCatalogRetry(startedAt, checkedAt) };
      updated.set(cwd, settling);
      if (updated.size > MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER) {
        const oldest = updated.keys().next().value;
        if (oldest !== undefined) updated.delete(oldest);
      }
      settlingSkillCatalogs.set(instance, updated);
      return settling;
    };
    const scanFailureKey = (instanceId: ProviderInstanceId, cwd: string | null) =>
      JSON.stringify([instanceId, cwd]);
    const setScanFailure = (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      failed: boolean,
      ownsScan: () => boolean,
    ) =>
      Ref.update(workspaceScanFailuresRef, (failures) => {
        if (!ownsScan()) return failures;
        const key = scanFailureKey(instanceId, cwd);
        if (failures.has(key) === failed) return failures;
        const next = new Set(failures);
        if (failed) next.add(key);
        else next.delete(key);
        return next;
      });
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: ProviderInstance;
      readonly cwd?: string;
    }>();
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        { readonly update?: ServerProviderUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    const syncSemaphore = yield* Semaphore.make(1);

    const persistProvider = Effect.fn("ProviderRegistry.persistProvider")(function* (
      provider: ServerProvider,
    ) {
      if (provider.driver === "piDurable") return;
      const key = snapshotInstanceKey(provider);
      if (isModelGatewayInstanceId(key)) return;
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId: key,
      }).pipe(Effect.provideService(Path.Path, path));
      const {
        workspaceSnapshots: _workspaceSnapshots,
        workspaceRescannedAt: _workspaceRescannedAt,
        ...machineProvider
      } = provider;
      yield* writeProviderStatusCache({ filePath, provider: machineProvider }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
    });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.update;
      if (!updateState) {
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return providerWithoutUpdateState;
      }
      return {
        ...provider,
        updateState,
      };
    });

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        readonly machineSkills?: {
          readonly instance: ProviderInstance;
          readonly unread: boolean;
          readonly pending: boolean;
        };
      },
    ) {
      const manifest = yield* manifestService.current;
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          for (const provider of nextProvidersWithUpdateState) {
            const key = snapshotInstanceKey(provider);
            const previous = mergedProviders.get(key);
            const skillRead = options?.machineSkills;
            const finishedSkillRead =
              skillRead &&
              !skillRead.pending &&
              (pendingMachineSkills.has(skillRead.instance) ||
                (!skillRead.unread && machineSkillFailures.has(skillRead.instance)));
            if (skillRead) {
              if (skillRead.unread) machineSkillFailures.add(skillRead.instance);
              else machineSkillFailures.delete(skillRead.instance);
              if (skillRead.pending) pendingMachineSkills.add(skillRead.instance);
              else pendingMachineSkills.delete(skillRead.instance);
            }
            const next =
              previous &&
              (skillRead?.unread || (skillRead?.pending && provider.skills.length === 0))
                ? { ...provider, skills: previous.skills }
                : provider;
            if (skillRead && previous && !Equal.equals(next.skills, previous.skills)) {
              machineSkillSnapshots.delete(skillRead.instance);
            }
            updatedKeys.add(key);
            const merged = options?.replace === true ? next : mergeProviderSnapshot(previous, next);
            mergedProviders.set(
              key,
              finishedSkillRead ? stampWorkspaceRescan(merged, provider.checkedAt) : merged,
            );
          }

          const providers = orderProviderSnapshots(
            [...mergedProviders.values()].map((provider) =>
              classifyCompatibility(provider, manifest),
            ),
          );
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) {
          // A newer upsert may have committed and published during the cache write; never republish an older array.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
      }

      return providers;
    });

    const compatibilityRefreshRunning = yield* Ref.make(false);
    // Reclassify the current model after fetch; republishing the old probe could overwrite newer health results.
    const refreshCompatibility = Effect.gen(function* () {
      if (!(yield* Ref.getAndSet(compatibilityRefreshRunning, true))) {
        yield* manifestService.refresh.pipe(
          Effect.andThen(upsertProviders([], { persist: false })),
          Effect.ensuring(Ref.set(compatibilityRefreshRunning, false)),
          Effect.forkIn(serviceScope),
        );
      }
    });
    const syncProvider = Effect.fn("syncProvider")(function* (
      instance: ProviderInstance,
      snapshot: ProviderSnapshot,
      options?: {
        readonly publish?: boolean;
      },
    ) {
      if (!(yield* isCurrentInstance(instance))) return yield* Ref.get(providersRef);
      const provider = withoutSkillReadStatus(snapshot);
      // Latest-version status cannot resolve a failed recommended-version install.
      if (provider.versionAdvisory?.status === "current") {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const action = previous.get(provider.instanceId);
          if (
            action?.targetVersion !== undefined ||
            (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(provider.instanceId);
          return next;
        });
      }
      const unread =
        snapshot.skillsUnread === true ||
        (instance.snapshotForCwd !== undefined &&
          provider.status === "error" &&
          provider.skills.length === 0);
      const providers = yield* upsertProviders([provider], {
        ...options,
        machineSkills: { instance, unread, pending: isProviderSkillListPending(snapshot) },
      });
      yield* refreshCompatibility;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          if (input.state === null || input.state.status === "idle") {
            next.delete(input.instanceId);
          } else {
            next.set(input.instanceId, { update: input.state, targetVersion: input.targetVersion });
          }
          return next;
        });

        const existingProviders = yield* Ref.get(providersRef);
        const matchingProvider = existingProviders.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        if (!matchingProvider) {
          return existingProviders;
        }

        const nextProvider = yield* applyProviderUpdateState(matchingProvider);
        return yield* upsertProviders([nextProvider], {
          persist: false,
        });
      },
    );

    const isCurrentInstance = (instance: ProviderInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
      const probe = yield* providerSource.refresh.pipe(
        Effect.andThen(providerSource.getSnapshot),
        Effect.exit,
      );
      // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
      if (!(yield* isCurrentInstance(instance))) {
        return yield* Ref.get(providersRef);
      }
      if (probe._tag === "Failure") {
        if (!Cause.hasInterruptsOnly(probe.cause)) {
          machineSkillFailures.add(instance);
        }
        return yield* Effect.failCause(probe.cause);
      }
      return yield* correlateSnapshotWithSource(providerSource, probe.value).pipe(
        Effect.flatMap((snapshot) => syncProvider(instance, snapshot)),
      );
    });

    type RefreshAllCompletion = Deferred.Deferred<ReadonlyArray<ServerProvider>>;
    // A refresh is how a user asks T3 to see a CLI installed since launch; a burst shares one probe.
    // Drivers copy the environment when built, so instances still missing their CLI are rebuilt
    // on the new PATH. They cannot have live sessions, and installed ones keep theirs.
    const refreshHostPath = yield* refreshWindowsPath().pipe(
      Effect.flatMap((changed) =>
        changed
          ? Ref.get(providersRef).pipe(
              Effect.flatMap((providers) =>
                instanceRegistryMutator.rebuild(
                  providers
                    .filter((provider) => provider.enabled && !provider.installed)
                    .map((provider) => provider.instanceId),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.cachedWithTTL(Duration.seconds(10)),
    );
    const refreshAllInFlightRef = yield* Ref.make<Option.Option<RefreshAllCompletion>>(
      Option.none(),
    );

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const claimed = yield* Ref.modify(
        refreshAllInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: RefreshAllCompletion },
          Option.Option<RefreshAllCompletion>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      );
      if (claimed.owner) {
        // Detach shared passes so the first caller's interruption cannot cancel other callers' work.
        // Syncing first keeps a refresh right after a rebuild from probing the replaced instance.
        yield* manifestService.current.pipe(
          Effect.flatMap(({ updatedAt }) =>
            syncLiveSourcesAndContinue.pipe(
              Effect.andThen(Ref.get(liveSubsRef)),
              Effect.flatMap((instances) =>
                Effect.forEach(instances.values(), (instance) => refreshOneSource(instance), {
                  concurrency: "unbounded",
                  discard: true,
                }),
              ),
              Effect.andThen(Ref.get(providersRef)),
              Effect.tap(() => Ref.set(probedManifestUpdatedAt, updatedAt)),
            ),
          ),
          Effect.onExit((exit) =>
            Ref.set(refreshAllInFlightRef, Option.none()).pipe(
              Effect.andThen(Deferred.done(claimed.completion, exit)),
            ),
          ),
          Effect.forkDetach,
        );
      }
      return yield* Deferred.await(claimed.completion);
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      return yield* refreshInstance(defaultInstanceIdForDriver(provider));
    });

    const instanceToRefresh = Effect.fn("ProviderRegistry.instanceToRefresh")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* refreshHostPath;
      yield* syncLiveSourcesAndContinue;
      return (yield* Ref.get(liveSubsRef)).get(instanceId);
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      const instance = yield* instanceToRefresh(instanceId);
      return yield* instance ? refreshOneSource(instance) : Ref.get(providersRef);
    });

    const reloadSecretsAndRefresh = Effect.fn("reloadSecretsAndRefresh")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      yield* instanceRegistryMutator.reloadSecrets(instanceId);
      return yield* instanceId === undefined ? refresh() : refreshInstance(instanceId);
    });

    const applySecretAndRefresh = Effect.fn("applySecretAndRefresh")(function* (
      reference: SecretReference,
      value: string,
    ) {
      const instanceIds = yield* instanceRegistryMutator.applySecret(reference, value);
      yield* Effect.forEach(instanceIds, refreshInstance, { discard: true });
      return yield* Ref.get(providersRef);
    });

    const refreshAfterUpdate = Effect.fn("refreshAfterUpdate")(function* (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) {
      yield* manifestService.forceRefresh;
      const instances = (yield* instanceRegistry.listInstances).filter(
        (instance) =>
          instance.driverKind === provider &&
          (instance.enabled || instance.instanceId === selectedInstanceId),
      );
      const failedInstances = new Set<ProviderInstanceId>();
      const recoverInstanceFailure = Effect.fn("recoverPostUpdateRefreshFailure")(function* (
        instanceId: ProviderInstanceId,
        cause: Cause.Cause<unknown>,
      ) {
        if (Cause.hasInterruptsOnly(cause)) {
          return yield* Effect.interrupt;
        }
        yield* Effect.logError("provider post-update refresh failed", {
          instanceId,
          cause: Cause.pretty(cause),
        });
        failedInstances.add(instanceId);
        // A cached ready snapshot cannot verify a successful update.
        return yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === instanceId
              ? { ...candidate, status: "error", message: "Provider refresh failed after update." }
              : candidate,
          ),
        );
      });
      // Instances can share the replaced service, so none may invalidate before it restarts.
      const selectedInstance = instances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      if (selectedInstance?.afterUpdate !== undefined) {
        // The probe below reports what is running, so a failed hook needs no status of its own.
        yield* selectedInstance.afterUpdate.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("provider post-update hook failed", {
                  instanceId: selectedInstance.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // Accounts can share an installation, but discovery must use each
      // instance's own executable, environment, and credentials.
      yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }).pipe(Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause))),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        (instance) =>
          refreshOneSource(instance).pipe(
            Effect.catchCause((cause) => recoverInstanceFailure(instance.instanceId, cause)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // A replaced instance's cached row did not come from this pass's probe.
      const refreshedInstances = yield* Effect.filter(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        isCurrentInstance,
      );
      const refreshedInstanceIds = new Set(
        refreshedInstances.map((instance) => instance.instanceId),
      );
      return (yield* Ref.get(providersRef)).filter((candidate) =>
        refreshedInstanceIds.has(candidate.instanceId),
      );
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) {
      // liveSubsRef trails reconciliation and could run a retired instance's command; read the registry.
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (!instance || instance.driverKind !== provider) {
        return makeManualProviderMaintenanceCapabilities(provider);
      }
      return yield* instance.snapshot.resolveMaintenance(options);
    });

    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        const rebuiltInstanceIds = new Set(
          newlyAdded
            .map(([instanceId]) => instanceId)
            .filter((instanceId) => previousSubs.has(instanceId)),
        );
        if (rebuiltInstanceIds.size > 0) {
          const invalidatedAt = DateTime.formatIso(yield* DateTime.now);
          const [previousProviders, providers] = yield* Ref.modify(
            providersRef,
            (previousProviders) => {
              const providers = previousProviders.map((provider) => {
                if (!rebuiltInstanceIds.has(provider.instanceId)) return provider;
                const { workspaceSnapshots: _workspaceSnapshots, ...machineSnapshot } = provider;
                return stampWorkspaceRescan(machineSnapshot, invalidatedAt);
              });
              return [[previousProviders, providers] as const, providers];
            },
          );
          if (haveProvidersChanged(previousProviders, providers)) {
            yield* PubSub.publish(changesPubSub, providers);
          }
        }

        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            correlateSnapshotWithSource(source, provider).pipe(
              Effect.flatMap((snapshot) => syncProvider(instance, snapshot)),
            ),
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
          if (instance.workspaceSkillChanges) {
            yield* Stream.runForEach(instance.workspaceSkillChanges, () =>
              Queue.offer(workspaceRescans, { instance }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const source = buildSnapshotSource(instance);
              const provider = yield* source.getSnapshot;
              // Boot shows the cached status until this instance's first check publishes a result.
              if (
                awaitingBootInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              yield* correlateSnapshotWithSource(source, provider).pipe(
                Effect.flatMap((snapshot) => syncProvider(instance, snapshot)),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        yield* upsertProviders(unavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            const providers = orderProviderSnapshots(
              previousProviders.filter((provider) =>
                knownInstanceIds.has(snapshotInstanceKey(provider)),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!knownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
      Scope.provide(serviceScope),
    );

    yield* Effect.forEach(
      bootInstances,
      (instance, index) => {
        const snapshot = fallbackProviders[index];
        return snapshot === undefined || awaitingBootInstances.has(instance)
          ? Effect.void
          : syncProvider(instance, snapshot, { publish: false });
      },
      { discard: true },
    );
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    yield* syncLiveSources;
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    const awaitMachineSkillDiscovery = Effect.fn("ProviderRegistry.awaitMachineSkillDiscovery")(
      function* (instance: ProviderInstance) {
        const ready = yield* Deferred.make<ProviderSnapshot>();
        yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => !isProviderSkillListPending(snapshot)),
          Stream.runForEach((snapshot) => Deferred.succeed(ready, snapshot)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const snapshot = yield* instance.snapshot.getSnapshot;
        return isProviderSkillListPending(snapshot) ? yield* Deferred.await(ready) : snapshot;
      },
      Effect.scoped,
      Effect.timeout("1 minute"),
    );

    const refreshMachineSkills = Effect.fn("ProviderRegistry.refreshMachineSkills")(function* (
      instanceId: ProviderInstanceId,
      refresh: boolean,
      checkSettling = true,
    ) {
      const instance = yield* refresh
        ? instanceToRefresh(instanceId)
        : instanceRegistry.getInstance(instanceId);
      if (!instance) return;
      if (instance.machineSkillDiscovery !== undefined) {
        yield* refreshWorkspaceSnapshot({
          instanceId,
          cwd: null,
          skillsOnly: true,
          checkSettling,
          ...(refresh ? { fresh: true, keepOtherInstances: true } : {}),
        }).pipe(Effect.catchCause(recoverRefreshFailure));
        return;
      }
      const firstCheck = (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
        ? instance.snapshot.ensureFirstCheck
        : undefined;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let completion = machineRefreshes.get(instance);
          if (
            completion === undefined &&
            (refresh ||
              firstCheck ||
              (pendingMachineSkills.has(instance) && !machineSkillFailures.has(instance)))
          ) {
            const claim = Deferred.makeUnsafe<void>();
            completion = claim;
            machineRefreshes.set(instance, claim);
            const finish = Effect.sync(() => machineRefreshes.delete(instance)).pipe(
              Effect.andThen(Deferred.succeed(claim, undefined)),
            );
            const discover = refresh
              ? refreshOneSource(instance)
              : (firstCheck ?? instance.snapshot.getSnapshot).pipe(
                  Effect.flatMap((snapshot) => syncProvider(instance, snapshot)),
                );
            yield* discover.pipe(
              Effect.andThen(awaitMachineSkillDiscovery(instance)),
              Effect.flatMap((snapshot) => syncProvider(instance, snapshot)),
              Effect.tapCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.sync(() => machineSkillFailures.add(instance)),
              ),
              Effect.catchCause(recoverRefreshFailure),
              Effect.interruptible,
              Effect.ensuring(finish),
              Effect.forkIn(serviceScope, { startImmediately: true }),
            );
          }
          if (completion !== undefined) yield* restore(Deferred.await(completion));
        }),
      );
    });

    const updateProviders = (
      update: (providers: ReadonlyArray<ServerProvider>) => ReadonlyArray<ServerProvider>,
    ) =>
      Ref.modify(providersRef, (currentProviders) => {
        const nextProviders = update(currentProviders);
        return [[currentProviders, nextProviders] as const, nextProviders];
      }).pipe(
        Effect.tap(([previousProviders, nextProviders]) =>
          haveProvidersChanged(previousProviders, nextProviders)
            ? PubSub.publish(changesPubSub, nextProviders)
            : Effect.void,
        ),
        Effect.map(([, nextProviders]) => nextProviders),
      );

    const peekThreadToolsProvider: ProviderRegistry["Service"]["peekThreadToolsProvider"] =
      Effect.fn("ProviderRegistry.peekThreadToolsProvider")(function* ({
        instanceId,
        configuredCwd,
        threadId,
      }) {
        const instance = yield* instanceRegistry.getInstance(instanceId);
        if (instance === undefined) return undefined;
        const { driverKind: driver, orchestrationAdapter: adapter } = instance;
        const backgroundWait = instance.enabled ? adapter.publishedBackgroundWait : false;
        const configured =
          instance.enabled &&
          (driver === "codex" || driver === "claudeAgent" || driver === "omp") &&
          configuredCwd !== undefined &&
          adapter.peekThreadToolsConfigured !== undefined
            ? yield* adapter.peekThreadToolsConfigured(configuredCwd, threadId)
            : undefined;
        return (yield* instanceRegistry.getInstance(instanceId)) === instance
          ? { driver, backgroundWait, configured }
          : undefined;
      });

    const readCapabilityInventory = Effect.fn("ProviderRegistry.readCapabilityInventory")(
      function* (input: { readonly instanceId: ProviderInstanceId; readonly cwd: string }) {
        const instance = yield* instanceRegistry.getInstance(input.instanceId);
        if (!instance?.enabled) return null;
        const inventory = instance.capabilityInventoryForCwd
          ? yield* instance.capabilityInventoryForCwd(input.cwd)
          : unknownCapabilityInventory();
        return (yield* instanceRegistry.getInstance(input.instanceId)) === instance
          ? inventory
          : null;
      },
    );

    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly scanCwd?: string;
      readonly fresh?: boolean;
      readonly skillsOnly?: true;
      readonly checkSettling?: boolean;
      readonly keepOtherInstances?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: ProviderInstance;
    }) {
      const { cwd } = input;
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      const workspaceSnapshotOf = (candidate: ServerProvider | undefined) =>
        cwd === null
          ? instance && machineSkillSnapshots.get(instance)
          : candidate?.workspaceSnapshots?.find((s) => s.cwd === cwd);
      // What clients saw before the awaited scan, which may already have published the change.
      const heldBeforeWait = input.rescan
        ? workspaceSnapshotOf(
            (yield* Ref.get(providersRef)).find(
              (candidate) => candidate.instanceId === input.instanceId,
            ),
          )
        : undefined;
      // A rescan waits for a running scan, which may have read files before the hook linked them.
      // Claims are read before snapshots: a scan publishes before it releases its claim.
      const runningScan = input.rescan
        ? (yield* Ref.get(workspaceRefreshesRef)).get(input.rescan)?.get(input.cwd)
        : undefined;
      if (runningScan) yield* Deferred.await(runningScan.completion);
      if (cwd !== null && input.fresh && !input.keepOtherInstances) {
        // Other instances reading this checkout hold, or are scanning, a list from before the
        // change: their scans may not publish, and their clients must fetch again.
        const released = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
          const ids = new Set<ProviderInstanceId>();
          const next = new Map(refreshes);
          for (const [instance, cwds] of refreshes) {
            if (instance.instanceId === input.instanceId || !cwds.has(cwd)) continue;
            const kept = new Map(cwds);
            kept.delete(cwd);
            if (kept.size) next.set(instance, kept);
            else next.delete(instance);
            ids.add(instance.instanceId);
          }
          return [ids, ids.size === 0 ? refreshes : next] as const;
        });
        const invalidatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId !== input.instanceId &&
            (released.has(candidate.instanceId) ||
              candidate.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd))
              ? stampWorkspaceRescan(dropProviderWorkspaceSnapshot(candidate, cwd), invalidatedAt)
              : candidate,
          ),
        );
      }
      const providers = yield* Ref.get(providersRef);
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      if (!provider?.enabled || instance === undefined) return providers;
      const snapshotForCwd = instance.snapshotForCwd;
      const machineDiscovery = instance.machineSkillDiscovery;
      const heldSnapshot = workspaceSnapshotOf(provider);
      const scanCwd = cwd === null ? null : (input.scanCwd ?? cwd);
      const readSnapshot =
        scanCwd !== null
          ? snapshotForCwd && Effect.suspend(() => snapshotForCwd(scanCwd))
          : typeof machineDiscovery === "function"
            ? Effect.suspend(machineDiscovery)
            : machineDiscovery === "neutral-directory" && snapshotForCwd
              ? neutralSkillDirectory.pipe(Effect.flatMap(snapshotForCwd))
              : undefined;
      if (readSnapshot === undefined) return providers;
      const inFlight = Ref.getUnsafe(workspaceRefreshesRef).get(instance)?.get(input.cwd);
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const previousSettling = settlingFor(instance, input.cwd, scanCwd);
      const settling =
        input.skillsOnly && input.checkSettling !== false ? previousSettling : undefined;
      if (
        !input.fresh &&
        !input.rescan &&
        (inFlight === undefined || (!input.skillsOnly && inFlight.scanCwd === scanCwd)) &&
        heldSnapshot &&
        (scanCwd === null || workspaceSnapshotScanDirectory(heldSnapshot) === scanCwd) &&
        (settling
          ? nowMs < settling.retryAt
          : (input.skillsOnly
              ? !isProviderSkillListPending(heldSnapshot)
              : !isProviderWorkspaceSnapshotPending(heldSnapshot)) &&
            isProviderWorkspaceSnapshotCurrent(heldSnapshot, nowMs))
      ) {
        return providers;
      }
      // Use scan start for TTL, not checkedAt inherited from the machine health check.
      const scannedAt = DateTime.formatIso(now);
      // A report never enrolls a cwd nobody requested, nor outlives the instance that made it.
      if (input.rescan && (input.rescan !== instance || (!runningScan && !heldSnapshot))) {
        return providers;
      }
      const token: WorkspaceRefresh = { scanCwd, completion: yield* Deferred.make<void>() };
      const ownsScan = () =>
        Ref.getUnsafe(workspaceRefreshesRef).get(instance)?.get(input.cwd) === token;
      // A machine refresh can change this cwd's snapshot, so the scan publishes against the result.
      const refreshMachineSnapshot = input.fresh
        ? (instance.invalidateCaches ?? Effect.void).pipe(
            Effect.andThen(refreshInstance(input.instanceId)),
            Effect.andThen(Ref.get(providersRef)),
            Effect.map((current) =>
              workspaceSnapshotOf(
                current.find((candidate) => candidate.instanceId === input.instanceId),
              ),
            ),
          )
        : Effect.succeed(heldSnapshot);
      const runScan = refreshMachineSnapshot.pipe(
        Effect.flatMap((scanBase) =>
          Effect.map(readSnapshot, (scopedSnapshot) => ({ scanBase, scopedSnapshot })),
        ),
        Effect.tap(({ scopedSnapshot }) =>
          setScanFailure(
            input.instanceId,
            input.cwd,
            scopedSnapshot.workspaceSkillsUnread === true,
            ownsScan,
          ),
        ),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : setScanFailure(input.instanceId, input.cwd, true, ownsScan).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (ownsScan())
                      setSkillCatalogSettling(instance, input.cwd, scanCwd, nowMs, undefined);
                  }),
                ),
              ),
        ),
        Effect.flatMap(({ scanBase, scopedSnapshot }) =>
          instanceRegistry.getInstance(input.instanceId).pipe(
            Effect.flatMap((currentInstance) => {
              if (currentInstance !== instance) return Ref.get(providersRef);
              return updateProviders((currentProviders) => {
                // Read ownership inside the update so a newer claim cannot race publication.
                if (!ownsScan()) return currentProviders;
                return currentProviders.map((candidate) => {
                  if (
                    candidate.instanceId !== input.instanceId ||
                    !Equal.equals(workspaceSnapshotOf(candidate), scanBase)
                  ) {
                    return candidate;
                  }
                  const nextSettling = setSkillCatalogSettling(
                    instance,
                    input.cwd,
                    scanCwd,
                    nowMs,
                    scopedSnapshot,
                  );
                  // Without driver command discovery, retain previous commands after failed health checks and retry.
                  const read = {
                    ...scopedSnapshot,
                    checkedAt: scannedAt,
                    slashCommandsPending:
                      scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error",
                  };
                  const settleAt =
                    nextSettling === undefined
                      ? undefined
                      : nextSettling.startedAt + SKILL_CATALOG_SETTLE_MS;
                  let scanned = candidate;
                  if (cwd === null) {
                    machineSkillSnapshots.set(
                      instance,
                      makeWorkspaceSnapshot(scanBase, "", {
                        ...read,
                        skills: read.skills.filter(
                          (skill) => activePromptCatalogCopyScope(skill, null) !== "project",
                        ),
                      }),
                    );
                  } else {
                    scanned = upsertProviderWorkspaceSnapshot(
                      candidate,
                      cwd,
                      read,
                      scanCwd ?? cwd,
                      settleAt,
                    );
                  }
                  // Clients keep fetched snapshots, so a changed rescan, or a fresh scan after a
                  // skill was created, edited or deleted, must tell them to fetch again.
                  const rescanned = workspaceSnapshotOf(scanned);
                  const held = heldBeforeWait ?? (input.fresh ? heldSnapshot : scanBase);
                  const sourceChanged =
                    scanCwd !== null &&
                    held !== undefined &&
                    workspaceSnapshotScanDirectory(held) !== scanCwd;
                  const contentsChanged =
                    !Equal.equals(rescanned?.skills, held?.skills) ||
                    (cwd !== null && !Equal.equals(rescanned?.slashCommands, held?.slashCommands));
                  const settlingChanged =
                    (previousSettling !== undefined || nextSettling !== undefined) &&
                    ((previousSettling === undefined) !== (nextSettling === undefined) ||
                      !Equal.equals(rescanned?.skills, held?.skills));
                  return sourceChanged ||
                    settlingChanged ||
                    ((input.rescan || input.fresh) && contentsChanged)
                    ? stampWorkspaceRescan(scanned, scannedAt)
                    : scanned;
                });
              });
            }),
          ),
        ),
        Effect.ensuring(
          Ref.update(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            if (current?.get(input.cwd) !== token) return refreshes;
            const next = new Map(refreshes);
            const nextCwds = new Map(current);
            nextCwds.delete(input.cwd);
            if (nextCwds.size) next.set(instance, nextCwds);
            else next.delete(instance);
            return next;
          }).pipe(Effect.andThen(Deferred.succeed(token.completion, undefined))),
        ),
      );
      // The claim and the fork happen together, so the token is always completed. The scan is
      // detached so a disconnecting owner cannot cancel the result its waiters depend on.
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const inFlight = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(instance);
            const running = current?.get(input.cwd);
            if (!input.fresh && running?.scanCwd === scanCwd)
              return [running.completion, refreshes] as const;
            const next = new Map(refreshes);
            next.set(instance, new Map(current).set(input.cwd, token));
            return [undefined, next] as const;
          });
          if (inFlight) return { inFlight } as const;
          return {
            // Starting now attaches the scan's `ensuring` before anything can close the scope.
            scan: yield* Effect.forkIn(runScan, serviceScope, { startImmediately: true }),
          } as const;
        }),
      );
      // Wait for the running scan: on-demand clients get its result only in this reply.
      if ("inFlight" in claim) {
        return yield* Deferred.await(claim.inFlight).pipe(Effect.andThen(Ref.get(providersRef)));
      }
      return yield* Fiber.join(claim.scan);
    });
    const folderSkillInventory = Effect.fn("ProviderRegistry.folderSkillInventory")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly instance: ProviderInstance;
        readonly cwd: string | null;
        readonly scanCwd?: string;
      }): Effect.fn.Return<WorkspaceSkillInventory> {
        // Claims first: a scan publishes before it releases its claim.
        const scanning = (yield* Ref.get(workspaceRefreshesRef))
          .get(input.instance)
          ?.has(input.cwd);
        const failed = (yield* Ref.get(workspaceScanFailuresRef)).has(
          scanFailureKey(input.instanceId, input.cwd),
        );
        const snapshot =
          input.cwd === null
            ? machineSkillSnapshots.get(input.instance)
            : (yield* Ref.get(providersRef))
                .find((candidate) => candidate.instanceId === input.instanceId)
                ?.workspaceSnapshots?.find((candidate) => candidate.cwd === input.cwd);
        const outcome = scanning
          ? "scanning"
          : snapshot === undefined || isProviderSkillListPending(snapshot)
            ? failed
              ? "failed"
              : "missing"
            : failed ||
                (input.scanCwd !== undefined &&
                  workspaceSnapshotScanDirectory(snapshot) !== input.scanCwd)
              ? "stale"
              : "current";
        const settling = settlingFor(input.instance, input.cwd, input.scanCwd ?? input.cwd);
        if (settling === undefined) return { outcome, snapshot };
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const retryAfterMs = Math.max(
          scanning ? SKILL_CATALOG_BACKOFF_MS[0] : 1,
          settling.retryAt - now,
        );
        return { outcome, snapshot, retryAfterMs };
      },
    );
    const workspaceSkillInventory = Effect.fn("ProviderRegistry.workspaceSkillInventory")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly cwd: string | null;
        readonly scanCwd?: string;
      }): Effect.fn.Return<WorkspaceSkillInventory> {
        const { instanceId, cwd } = input;
        const instance = yield* instanceRegistry.getInstance(instanceId);
        if (cwd !== null) {
          if (instance?.snapshotForCwd === undefined) return { outcome: "unsupported" };
          return yield* folderSkillInventory({ ...input, instance, cwd });
        }
        const provider = Ref.getUnsafe(providersRef).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        const machineSkills = provider?.skills ?? [];
        if (instance?.machineSkillDiscovery !== undefined) {
          const inventory = yield* folderSkillInventory({
            instanceId,
            instance,
            cwd: null,
          });
          if (inventory.outcome === "unsupported") return inventory;
          return {
            ...inventory,
            snapshot: undefined,
            machineSkills: inventory.snapshot?.skills ?? [],
          };
        }
        const inventory = { snapshot: undefined, machineSkills };
        if (instance && machineRefreshes.has(instance)) {
          return { ...inventory, outcome: "scanning" };
        }
        if (instance && machineSkillFailures.has(instance)) {
          return { ...inventory, outcome: machineSkills.length > 0 ? "stale" : "failed" };
        }
        if (instance && pendingMachineSkills.has(instance)) {
          return { ...inventory, outcome: "missing" };
        }
        if (
          instance?.snapshotForCwd === undefined &&
          instance?.machineSkillsFromStatus !== true &&
          machineSkills.length === 0
        ) {
          return { outcome: "unsupported" };
        }
        return { ...inventory, outcome: "current" };
      },
    );

    const personalSkillReaders = Effect.fn("ProviderRegistry.personalSkillReaders")(function* (
      skillsFolder: string,
    ) {
      const resolve = (folder: string) =>
        fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
      const readers = new Set<ProviderInstanceId>();
      for (const instance of yield* instanceRegistry.listInstances) {
        if (!instance.enabled || instance.personalSkillRoots === undefined) continue;
        for (const root of yield* instance.personalSkillRoots) {
          if ((yield* resolve(root)) === skillsFolder) readers.add(instance.instanceId);
        }
      }
      return readers;
    });

    // A changed personal skill folder feeds every folder these instances list, so all of them go.
    const invalidateWorkspaceCatalogs = Effect.fn("ProviderRegistry.invalidateWorkspaceCatalogs")(
      function* (instanceIds: ReadonlySet<ProviderInstanceId>) {
        if (instanceIds.size === 0) return;
        const instances = yield* instanceRegistry.listInstances;
        // Scans in flight may have read the folder before the change, so they may not publish.
        yield* Ref.update(workspaceRefreshesRef, (refreshes) => {
          for (const instance of instances) {
            if (instanceIds.has(instance.instanceId)) {
              machineSkillSnapshots.delete(instance);
              settlingSkillCatalogs.get(instance)?.delete(null);
            }
          }
          const next = new Map(refreshes);
          for (const instance of refreshes.keys()) {
            if (instanceIds.has(instance.instanceId)) next.delete(instance);
          }
          return next.size === refreshes.size ? refreshes : next;
        });
        const invalidatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* updateProviders((providers) =>
          providers.map((candidate) => {
            if (!instanceIds.has(candidate.instanceId)) return candidate;
            const { workspaceSnapshots: _dropped, ...machine } = candidate;
            return stampWorkspaceRescan(machine, invalidatedAt);
          }),
        );
      },
    );

    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      (cwd === undefined
        ? isCurrentInstance(instance).pipe(
            Effect.flatMap((current) =>
              current ? invalidateWorkspaceCatalogs(new Set([instance.instanceId])) : Effect.void,
            ),
          )
        : refreshWorkspaceSnapshot({ instanceId: instance.instanceId, cwd, rescan: instance })
      ).pipe(Effect.ignoreCause({ log: true })),
    ).pipe(Effect.forkScoped);

    const invalidateModelCaches = Effect.fn("ProviderRegistry.invalidateModelCaches")(function* (
      input: Parameters<ProviderRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      yield* Effect.forEach(
        instances.filter(
          (instance) => input.instanceId === undefined || input.instanceId === instance.instanceId,
        ),
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            // Instance and full refreshes resolve installer metadata fresh
            // themselves; a cached workspace refresh needs it resolved here.
            const maintenance = yield* instance.snapshot.resolveMaintenance({
              fresh:
                input.instanceId !== undefined && input.cwd !== undefined && input.fresh !== true,
            });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    });

    const refreshModelCatalog = Effect.fn("ProviderRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* refreshAll();
      }
    });

    const withManagedHosts = Effect.fn("ProviderRegistry.withManagedHosts")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
      if (hostLifecycle === undefined) return providers;
      const hosts = yield* hostLifecycle.hosts;
      const current = providers.map((provider) => {
        if (provider.driver !== PI_DURABLE_DRIVER) return provider;
        const host = hosts.get(provider.instanceId);
        if (host === undefined) return provider;
        if (
          host.phase === "stopped" &&
          host.queueHeld !== true &&
          host.removalBlocked !== true &&
          host.recovery === undefined &&
          provider.managedHost !== undefined
        )
          return provider;
        const admissionClosed =
          host.phase === "recovery-required" ||
          host.phase === "stopping" ||
          host.phase === "unavailable" ||
          host.recovery !== undefined ||
          host.queueHeld === true;
        return {
          ...provider,
          ...(admissionClosed ? { startAvailability: "unavailable" as const } : {}),
          managedHost: host,
        };
      });
      const known = new Set(current.map(({ instanceId }) => instanceId));
      for (const [instanceId, host] of hosts) {
        if (
          known.has(instanceId) ||
          (host.epoch === undefined &&
            host.recovery === undefined &&
            host.removalBlocked !== true &&
            host.queueHeld !== true)
        )
          continue;
        current.push({
          ...(yield* buildUnavailableProviderSnapshot({
            driverKind: PI_DURABLE_DRIVER,
            instanceId,
            displayName: "Pi Durable",
            reason: "This host has no configured provider instance.",
            checkedAt: "1970-01-01T00:00:00.000Z",
          })),
          managedHost: host,
        });
      }
      return current;
    });
    const getProviders = Ref.get(providersRef).pipe(Effect.flatMap(withManagedHosts));
    const rawChanges = Stream.fromPubSub(changesPubSub);
    const streamChanges =
      hostLifecycle === undefined
        ? rawChanges
        : Stream.merge(rawChanges, hostLifecycle.changes).pipe(
            Stream.mapEffect(() => getProviders),
            Stream.changes,
          );
    return {
      getProviders,
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withManagedHosts),
        ),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withManagedHosts),
        ),
      refreshMachineSkills,
      reloadSecretsAndRefresh: (instanceId?: ProviderInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withManagedHosts),
        ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withManagedHosts),
        ),
      peekThreadToolsProvider,
      readCapabilityInventory,
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.flatMap(withManagedHosts),
        ),
      workspaceSkillInventory,
      invalidateWorkspaceCatalogs,
      personalSkillReaders,
      refreshAfterUpdate: (provider, instanceId) =>
        refreshAfterUpdate(provider, instanceId).pipe(Effect.flatMap(withManagedHosts)),
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState: (input) =>
        setProviderMaintenanceActionState(input).pipe(Effect.flatMap(withManagedHosts)),
      streamChanges,
    } satisfies ProviderRegistry["Service"];
  }),
);
