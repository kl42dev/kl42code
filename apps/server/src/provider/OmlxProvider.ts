import {
  type ClaudeSettings,
  type ModelCapabilities,
  type OmlxSettings,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSubProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderWorkspaceSnapshot } from "@t3tools/provider-core/server/driver";
import { discoverClaudeSkills } from "./Drivers/ClaudeSkills.ts";
import {
  type NormalizedOmlxServerUrl,
  type OmlxAdminModel,
  type OmlxServerProbeResult,
  normalizeOmlxServerUrl,
  probeOmlxServer,
} from "./OmlxClient.ts";

const DEFAULT_OMLX_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const OMLX_PRESENTATION = {
  displayName: "oMLX",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

const NON_CHAT_MODEL_TYPES = new Set([
  "embedding",
  "embeddings",
  "reranker",
  "rerank",
  "audio",
  "whisper",
  "tts",
  "stt",
  "asr",
  "ocr",
]);

function isNonChatModelType(type: string | undefined): boolean {
  if (!type) return false;
  return NON_CHAT_MODEL_TYPES.has(type.trim().toLowerCase());
}

const LOADED_SUB_PROVIDER = "Loaded";
const AVAILABLE_SUB_PROVIDER = "Available";

interface MergedOmlxModel {
  readonly slug: string;
  readonly loaded: boolean | undefined;
  readonly pinned: boolean;
}

export function buildOmlxModels(
  probe: OmlxServerProbeResult,
  customModels: OmlxSettings["customModels"],
): {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly subProviders?: ReadonlyArray<ServerProviderSubProvider>;
  readonly loadedCount: number;
  readonly totalDiscovered: number;
} {
  const adminByKey = new Map<string, OmlxAdminModel>();
  for (const adminModel of probe.adminModels ?? []) {
    adminByKey.set(adminModel.id, adminModel);
    if (adminModel.canonicalId) adminByKey.set(adminModel.canonicalId, adminModel);
    if (adminModel.alias) adminByKey.set(adminModel.alias, adminModel);
  }

  const seenAdmin = new Set<OmlxAdminModel>();
  const seenSlugs = new Set<string>();
  const merged: Array<MergedOmlxModel> = [];

  for (const listed of probe.models) {
    const admin = adminByKey.get(listed.id);
    if (admin) seenAdmin.add(admin);
    if (isNonChatModelType(admin?.type)) continue;
    if (seenSlugs.has(listed.id)) continue;
    seenSlugs.add(listed.id);
    merged.push({
      slug: listed.id,
      loaded: admin?.loaded,
      pinned: admin?.pinned === true,
    });
  }

  for (const adminModel of probe.adminModels ?? []) {
    if (seenAdmin.has(adminModel) || isNonChatModelType(adminModel.type)) continue;
    const slug = adminModel.alias ?? adminModel.id;
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    merged.push({
      slug,
      loaded: adminModel.loaded,
      pinned: adminModel.pinned === true,
    });
  }

  const hasLoadedMetadata = merged.some((entry) => typeof entry.loaded === "boolean");
  const sorted = [...merged].toSorted((left, right) => {
    const leftRank = left.loaded === true ? (left.pinned ? 0 : 1) : 2;
    const rightRank = right.loaded === true ? (right.pinned ? 0 : 1) : 2;
    return leftRank - rightRank || left.slug.localeCompare(right.slug);
  });

  const builtInModels: Array<ServerProviderModel> = sorted.map((entry, index) => ({
    slug: entry.slug,
    name: entry.slug,
    isCustom: false,
    ...(index === 0 ? { isDefault: true } : {}),
    ...(hasLoadedMetadata
      ? { subProvider: entry.loaded === true ? LOADED_SUB_PROVIDER : AVAILABLE_SUB_PROVIDER }
      : {}),
    capabilities: DEFAULT_OMLX_MODEL_CAPABILITIES,
  }));

  const models = providerModelsFromSettings(
    builtInModels,
    customModels,
    DEFAULT_OMLX_MODEL_CAPABILITIES,
  );

  const loadedCount = sorted.filter((entry) => entry.loaded === true).length;
  const availableCount = sorted.length - loadedCount;
  const subProviders: Array<ServerProviderSubProvider> = [];
  if (hasLoadedMetadata) {
    if (loadedCount > 0) subProviders.push({ name: LOADED_SUB_PROVIDER });
    if (availableCount > 0) subProviders.push({ name: AVAILABLE_SUB_PROVIDER });
  }

  return {
    models,
    ...(subProviders.length > 0 ? { subProviders } : {}),
    loadedCount,
    totalDiscovered: sorted.length,
  };
}

function formatGb(value: number): string {
  return value >= 10 ? value.toFixed(1) : value.toFixed(2).replace(/\.?0+$/, "");
}

export function formatOmlxStatusMessage(input: {
  readonly normalizedUrl: NormalizedOmlxServerUrl;
  readonly probe: OmlxServerProbeResult;
  readonly loadedCount: number;
  readonly totalDiscovered: number;
}): string | undefined {
  const parts: Array<string> = [];
  if (!input.normalizedUrl.isLoopback) {
    parts.push(input.normalizedUrl.host);
  }
  if (input.probe.adminModels !== undefined && input.totalDiscovered > 0) {
    parts.push(`${input.loadedCount}/${input.totalDiscovered} loaded`);
  } else if (input.totalDiscovered > 0) {
    parts.push(`${input.totalDiscovered} ${input.totalDiscovered === 1 ? "model" : "models"}`);
  }
  const stats = input.probe.stats;
  if (stats?.processRssGb !== undefined && stats.systemTotalGb !== undefined) {
    parts.push(`${formatGb(stats.processRssGb)} / ${formatGb(stats.systemTotalGb)} GB RAM`);
  } else if (stats?.processRssGb !== undefined) {
    parts.push(`${formatGb(stats.processRssGb)} GB RAM`);
  }
  if (stats?.ssdCacheUsedGb !== undefined && stats.ssdCacheUsedGb > 0) {
    parts.push(`SSD cache ${formatGb(stats.ssdCacheUsedGb)} GB`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runClaudeVersionProbe = Effect.fn("OmlxProvider.runClaudeVersionProbe")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const spawnCommand = yield* resolveSpawnCommand(binaryPath, ["--version"], {
    env: environment,
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    env: environment,
    shell: spawnCommand.shell,
  });
  return yield* spawnAndCollect(binaryPath, command);
});

export function toClaudeSettingsView(settings: OmlxSettings): ClaudeSettings {
  return {
    enabled: settings.enabled,
    binaryPath: settings.binaryPath,
    homePath: settings.homePath,
    customModels: settings.customModels,
    launchArgs: settings.launchArgs,
    autoCompactWindow: "",
    idleCompaction: "off",
  };
}

export const checkOmlxProviderStatus = Effect.fn("OmlxProvider.checkOmlxProviderStatus")(function* (
  settings: OmlxSettings,
  resolvedApiKey: string,
  claudeEnvironment: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
> {
  const checkedAt = yield* nowIso;
  const fallbackModels = providerModelsFromSettings(
    [],
    settings.customModels,
    DEFAULT_OMLX_MODEL_CAPABILITIES,
  );

  if (!settings.enabled) {
    return buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "oMLX is disabled in T3 Code settings.",
      },
    });
  }

  const normalizedUrl = normalizeOmlxServerUrl(settings.serverUrl);
  if (normalizedUrl === null) {
    return buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Invalid oMLX Server URL. Use an http:// or https:// address such as http://127.0.0.1:8000 or http://mac-studio.local:8000.",
      },
    });
  }

  const [versionProbe, serverProbe, skills] = yield* Effect.all(
    [
      runClaudeVersionProbe(settings.binaryPath, claudeEnvironment).pipe(
        Effect.timeoutOption("4 seconds"),
        Effect.result,
      ),
      probeOmlxServer({ baseUrl: normalizedUrl.baseUrl, apiKey: resolvedApiKey }).pipe(
        Effect.result,
      ),
      discoverClaudeSkills(toClaudeSettingsView(settings), cwd, claudeEnvironment),
    ],
    { concurrency: "unbounded" },
  );

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    const missing = isCommandMissingCause(error);
    return buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      skills,
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? `Claude Code CLI (${settings.binaryPath}) is required to run oMLX sessions and was not found on PATH.`
          : `Failed to execute Claude Code CLI (${settings.binaryPath}) for oMLX.`,
      },
    });
  }

  if (versionProbe.success._tag === "None") {
    return buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      skills,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Claude Code CLI timed out while checking version.",
      },
    });
  }

  const cliVersionResult = versionProbe.success.value;
  const claudeVersion = parseCliVersionResult(cliVersionResult);
  if (cliVersionResult.code !== 0) {
    return buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: fallbackModels,
      slashCommands: [COMPACT_SLASH_COMMAND],
      skills,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Claude Code CLI is installed but failed to run.",
      },
    });
  }

  if (Result.isFailure(serverProbe)) {
    const error = serverProbe.failure;
    return {
      ...buildServerProvider({
        presentation: OMLX_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        slashCommands: [COMPACT_SLASH_COMMAND],
        skills,
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth:
            error.kind === "auth"
              ? {
                  status: "unauthenticated",
                  type: "apiKey",
                  label: "oMLX API key",
                  endpoint: normalizedUrl.origin,
                }
              : {
                  status: "unknown",
                  endpoint: normalizedUrl.origin,
                },
          message: error.detail,
        },
      }),
      installedVersion: claudeVersion,
      supportsTextGeneration: true,
    };
  }

  const probe = serverProbe.success;
  const catalog = buildOmlxModels(probe, settings.customModels);
  const statusMessage =
    catalog.models.length === 0
      ? `Connected to oMLX at ${normalizedUrl.origin}, but no chat models were found. Add or download a model in oMLX and refresh.`
      : formatOmlxStatusMessage({
          normalizedUrl,
          probe,
          loadedCount: catalog.loadedCount,
          totalDiscovered: catalog.totalDiscovered,
        });

  return {
    ...buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: catalog.models,
      slashCommands: [COMPACT_SLASH_COMMAND],
      skills,
      probe: {
        installed: true,
        version: probe.serverInfo?.version ?? null,
        status: catalog.models.length > 0 ? "ready" : "warning",
        auth: {
          status: "authenticated",
          type: "omlx",
          label: normalizedUrl.isLoopback ? "Local oMLX" : `oMLX (${normalizedUrl.host})`,
          endpoint: normalizedUrl.origin,
        },
        ...(statusMessage ? { message: statusMessage } : {}),
      },
    }),
    ...(catalog.subProviders ? { subProviders: catalog.subProviders } : {}),
    installedVersion: claudeVersion,
    supportsTextGeneration: true,
  };
});

export const makePendingOmlxProvider = Effect.fn("OmlxProvider.makePendingOmlxProvider")(function* (
  settings: OmlxSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* nowIso;
  const models = providerModelsFromSettings(
    [],
    settings.customModels,
    DEFAULT_OMLX_MODEL_CAPABILITIES,
  );

  if (!settings.enabled) {
    return {
      ...buildServerProvider({
        presentation: OMLX_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "oMLX is disabled in T3 Code settings.",
        },
      }),
      supportsTextGeneration: true,
    };
  }

  return {
    ...buildServerProvider({
      presentation: OMLX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "oMLX provider status has not been checked in this session yet.",
      },
    }),
    supportsTextGeneration: true,
  };
});

export const probeOmlxWorkspaceSnapshot = Effect.fn("OmlxProvider.probeOmlxWorkspaceSnapshot")(
  function* (
    settings: OmlxSettings,
    machineSnapshot: ServerProvider,
    cwd: string,
    claudeEnvironment: NodeJS.ProcessEnv,
  ): Effect.fn.Return<ProviderWorkspaceSnapshot, never, FileSystem.FileSystem | Path.Path> {
    if (!settings.enabled) return machineSnapshot;
    const skills = yield* discoverClaudeSkills(
      toClaudeSettingsView(settings),
      cwd,
      claudeEnvironment,
    );
    return {
      ...machineSnapshot,
      skills,
      slashCommands: machineSnapshot.slashCommands,
    };
  },
);
