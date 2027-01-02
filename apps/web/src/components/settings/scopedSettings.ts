import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  formatProjectCheckoutLabels,
  readStoredProjectContextPolicy,
} from "@t3tools/client-runtime/state/threads";
import {
  type ClientSettingsPatch,
  CloudSpeechCredentials,
  type ContextPolicy,
  DEFAULT_CLIENT_SETTINGS,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  globalIdleCompaction,
  idleCompactionPatch,
  isNullableProjectSettingsOverride,
  readsIdleCompactionModes,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  secretSettingsFields,
  ServerSettings,
  type T3ProjectFile,
  type ServerSettingsPatch,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  WsurfPreviewHostSettings,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  clearProjectSettingsOverrides,
  projectSettingsEntry,
  resolveProjectSettings,
  resolveWorktreeCleanup,
  type ProjectSettingSource,
} from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

import type { ResolvedSettingsScope } from "./settingsScope";

export type ScopedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

interface ScopedSettingsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl?: string | null;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: {
    readonly settings: ServerSettings;
    readonly environment?: {
      readonly capabilities?: Partial<ExecutionEnvironmentCapabilities> &
        Readonly<Record<string, unknown>>;
    };
  } | null;
}

const SERVER_KEYS = new Set<string>(Object.keys(ServerSettings.fields));
const CLIENT_KEYS = new Set<string>(Object.keys(DEFAULT_CLIENT_SETTINGS));
const PROJECT_SCOPED_KEYS = new Set<string>(PROJECT_SCOPED_SERVER_SETTING_KEYS);

export function isProjectScopedSettingKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_KEYS.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isConnectedWithConfig(
  environment: Pick<ScopedSettingsEnvironment, "connection" | "serverConfig">,
) {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

/**
 * A server save shown before its environment pushes the new settings back. It applies while in
 * flight, and after success only until that environment's settings change from `settledOver`.
 */
export interface PendingScopedWrite {
  readonly save: object;
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
  readonly settledOver?: ServerSettings;
}

export const pendingScopedWritesAtom = Atom.make<readonly PendingScopedWrite[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-settings:pending-scoped-writes"),
);

const pendingWriteApplies = (write: PendingScopedWrite, settings: ServerSettings | undefined) =>
  settings !== undefined && (write.settledOver === undefined || write.settledOver === settings);

/** Settles one environment's write: a failure or an already-pushed result drops it. */
export function settlePendingScopedWrites(
  writes: readonly PendingScopedWrite[],
  target: Pick<PendingScopedWrite, "save" | "environmentId">,
  readSettings: (environmentId: EnvironmentId) => ServerSettings | undefined,
  saved?: ServerSettings,
): readonly PendingScopedWrite[] {
  return writes.flatMap((write) => {
    const current = readSettings(write.environmentId);
    if (write.save !== target.save || write.environmentId !== target.environmentId) {
      return pendingWriteApplies(write, current) ? [write] : [];
    }
    if (saved === undefined || current === undefined || Equal.equals(current, saved)) return [];
    return [{ ...write, settledOver: current }];
  });
}

export function applyPendingScopedWrites<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
  writes: readonly PendingScopedWrite[],
): readonly T[] {
  if (writes.length === 0) return environments;
  return environments.map((environment) => {
    const config = environment.serverConfig;
    if (config === null) return environment;
    const settings = writes.reduce(
      (current, write) =>
        write.environmentId === environment.environmentId &&
        pendingWriteApplies(write, config.settings)
          ? applyServerSettingsPatch(current, write.patch)
          : current,
      config.settings,
    );
    if (settings === config.settings) return environment;
    // Legacy servers read `compactIdleThreads`, so project the mode back onto it.
    const { idleCompaction: _mode, ...legacy } = settings;
    const projected =
      config.settings.idleCompaction === undefined
        ? { ...legacy, ...idleCompactionPatch(config.settings, globalIdleCompaction(settings)) }
        : settings;
    return { ...environment, serverConfig: { ...config, settings: projected } };
  });
}

/** The representative supplies display values, never the set of write targets. */
export function selectScopedSettingsEnvironments<T extends ScopedSettingsEnvironment>(
  scope: ResolvedSettingsScope,
  available: readonly T[],
  primaryEnvironmentId: EnvironmentId | null,
) {
  const selectedIds = new Set(scope.environmentIds);
  const environments = available.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const connectedEnvironments = environments.filter(isConnectedWithConfig);
  const environment =
    connectedEnvironments.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    connectedEnvironments[0] ??
    null;
  return { environments, connectedEnvironments, environment };
}

export interface ScopedSettingsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: Readonly<Record<ProjectScopedServerSettingKey, ProjectSettingSource>>;
}

export function resolveScopedSettingsTargets(
  scope: ResolvedSettingsScope,
  connectedEnvironments: readonly ScopedSettingsEnvironment[],
  // A member absent here has no file tier yet; null is a missing or invalid file.
  projectFiles?: ReadonlyMap<string, T3ProjectFile | null>,
): readonly ScopedSettingsTarget[] {
  const byId = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = byId.get(member.environmentId);
      if (!environment?.serverConfig) return [];
      const projectFile = projectFiles?.get(member.physicalProjectKey);
      const resolved =
        projectFile === undefined
          ? resolveProjectSettings(environment.serverConfig.settings, member.id)
          : resolveProjectSettings(environment.serverConfig.settings, member.id, null, projectFile);
      return [
        {
          environmentId: member.environmentId,
          label: environment.label,
          projectId: member.id,
          settings: resolved.settings,
          sources: resolved.sources,
        },
      ];
    });
  }
  return connectedEnvironments.flatMap((environment) =>
    environment.serverConfig
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            projectId: null,
            settings: environment.serverConfig.settings,
            sources: resolveProjectSettings(environment.serverConfig.settings, null).sources,
          },
        ]
      : [],
  );
}

export function scopedSettingsAreMixed(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}

/**
 * Servers store the idle compaction mode differently by version, so selected
 * environments are compared by the mode each resolves to, and "Never" is offered
 * only when every one of them can store it.
 */
export function scopedIdleCompaction(targets: readonly Pick<ScopedSettingsTarget, "settings">[]) {
  const modes = targets.map((candidate) => globalIdleCompaction(candidate.settings));
  return {
    mixed: modes.some((mode) => mode !== modes[0]),
    neverAvailable: targets.every((candidate) => readsIdleCompactionModes(candidate.settings)),
  };
}

export type ScopedSettingSource = ProjectSettingSource | "mixed";

export function scopedSettingsSource(
  targets: readonly Pick<ScopedSettingsTarget, "sources">[],
  keys: readonly (keyof ServerSettings)[],
): ScopedSettingSource {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0 || targets.length === 0) return "environment";
  const sources = new Set(targets.flatMap((target) => scoped.map((key) => target.sources[key])));
  return sources.size > 1
    ? "mixed"
    : sources.has("project")
      ? "project"
      : sources.has("t3.json")
        ? "t3.json"
        : "environment";
}

interface ScopedServerWrite {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly patch: ServerSettingsPatch;
  readonly previous: ServerSettings;
}

function projectOverrideWrites(
  scope: Extract<ResolvedSettingsScope, { kind: "project" | "checkout" }>,
  environments: readonly ScopedSettingsEnvironment[],
  update: (
    current: ProjectSettingsOverrides,
    settings: ServerSettings,
    projectId: ProjectId,
  ) => ProjectSettingsOverrides | null,
): ScopedServerWrite[] {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const member of scope.members) {
    const environment = byId.get(member.environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") {
      continue;
    }
    const settings = environment.serverConfig.settings;
    const entry = update(settings.projectSettingsOverrides[member.id] ?? {}, settings, member.id);
    const existing = writes.get(member.environmentId);
    writes.set(member.environmentId, {
      environmentId: member.environmentId,
      label: environment.label,
      previous: settings,
      patch: {
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [member.id]: entry,
        },
      },
    });
  }
  return [...writes.values()];
}

/** Puts an idle compaction mode in the form each destination server reads. */
function forDestination(previous: ServerSettings, patch: ServerSettingsPatch): ServerSettingsPatch {
  if (patch.idleCompaction === undefined) return patch;
  const { idleCompaction, compactIdleThreads: _legacy, ...rest } = patch;
  return { ...rest, ...idleCompactionPatch(previous, idleCompaction) };
}

export function planScopedSettingsPatch(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  patch: ScopedSettingsPatch,
  options?: { readonly deviceOnly?: boolean },
) {
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const refusesClientKeys = isProjectScope && options?.deviceOnly !== true;
  const clientKeys = Object.keys(patch).filter(
    (key) => CLIENT_KEYS.has(key) && !SERVER_KEYS.has(key),
  );
  const serverPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => SERVER_KEYS.has(key)),
  ) as ServerSettingsPatch;
  const serverKeys = Object.keys(serverPatch);
  const { connectedEnvironments } = selectScopedSettingsEnvironments(scope, environments, null);
  // Client settings are stored per device, so a project has nowhere to keep an override.
  const unscopableKeys = isProjectScope
    ? [
        ...(refusesClientKeys ? clientKeys : []),
        ...serverKeys.filter((key) => !isProjectScopedSettingKey(key)),
      ]
    : [];
  const clientPatch = Object.fromEntries(
    refusesClientKeys ? [] : Object.entries(patch).filter(([key]) => clientKeys.includes(key)),
  ) as ClientSettingsPatch;
  const serverWrites: ScopedServerWrite[] =
    serverKeys.length === 0
      ? []
      : isProjectScope
        ? unscopableKeys.length > 0
          ? []
          : projectOverrideWrites(scope, environments, (current, settings, projectId) => {
              // Override entries store whole objects; complete partial patches from each target's effective
              // value.
              const effective = resolveProjectSettings(settings, projectId).settings;
              const next: Record<string, unknown> = { ...current };
              for (const [key, value] of Object.entries<unknown>(serverPatch)) {
                if (key === "worktreeCleanup" && serverPatch.worktreeCleanup?.mode === "custom") {
                  next[key] = {
                    mode: "custom",
                    rules: {
                      ...resolveWorktreeCleanup(settings, projectId),
                      ...serverPatch.worktreeCleanup.rules,
                    },
                  };
                  continue;
                }
                // Inherit sends null; remove overrides whose keys cannot store null.
                if (
                  value === null &&
                  !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
                ) {
                  delete next[key];
                  continue;
                }
                const base: unknown = effective[key as keyof ServerSettings];
                // A new model must not inherit the previous model's options.
                if (
                  isPlainObject(value) &&
                  isPlainObject(base) &&
                  (key === "defaultModelSelection" ||
                    key === "sourceControlWriterModelSelection" ||
                    key === "reviewGuideModelSelection" ||
                    key === "textGenerationModelSelection") &&
                  (value.instanceId !== undefined || value.model !== undefined)
                ) {
                  next[key] = { instanceId: base.instanceId, model: base.model, ...value };
                  continue;
                }
                next[key] =
                  isPlainObject(value) && isPlainObject(base) ? { ...base, ...value } : value;
              }
              return projectSettingsEntry(next as ProjectSettingsOverrides);
            })
        : scope.kind === "all" || scope.kind === "environment"
          ? connectedEnvironments.flatMap((environment) => {
              const previous = environment.serverConfig?.settings;
              if (!previous) return [];
              return [
                {
                  environmentId: environment.environmentId,
                  label: environment.label,
                  previous,
                  patch: forDestination(
                    previous,
                    previous.worktreeCleanup != null &&
                      serverPatch.storageCleanup &&
                      Object.keys(serverPatch.storageCleanup).some((key) =>
                        key.startsWith("worktree"),
                      )
                      ? {
                          ...serverPatch,
                          worktreeCleanup: {
                            mode: "custom",
                            rules: {
                              ...resolveWorktreeCleanup(previous, null),
                              ...Object.fromEntries(
                                Object.entries(serverPatch.storageCleanup).filter(([key]) =>
                                  key.startsWith("worktree"),
                                ),
                              ),
                            },
                          },
                        }
                      : serverPatch,
                  ),
                },
              ];
            })
          : [];
  const hasClientWrite = Object.keys(clientPatch).length > 0;
  const hasWrite = hasClientWrite || serverWrites.length > 0;
  const unavailableReason =
    hasWrite || Object.keys(patch).length === 0
      ? null
      : scope.kind === "unavailable"
        ? scope.message
        : unscopableKeys.length > 0
          ? m(msg("This setting is environment-wide and cannot be overridden by a project."))
          : isProjectScope
            ? m(
                msg(
                  "Connect the selected checkouts, or update their environments, to save a project override.",
                ),
              )
            : scope.kind === "environment"
              ? m(msg("Connect {environment} to save this setting.", { environment: scope.label }))
              : m(msg("Connect an environment to save this setting."));
  return { clientPatch, hasClientWrite, serverWrites, unavailableReason };
}

export function planScopedSettingsClear(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const serverWrites =
    scope.kind === "project" || scope.kind === "checkout"
      ? projectOverrideWrites(scope, environments, (_current, settings, projectId) =>
          clearProjectSettingsOverrides(settings, projectId, keys),
        )
      : [];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0
        ? null
        : m(
            msg(
              "Connect the selected checkouts, or update their environments, to reset this override.",
            ),
          ),
  };
}

export interface ProjectOverrideEntry {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export function listProjectOverrides(
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly (keyof ServerSettings)[],
): readonly ProjectOverrideEntry[] {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0) return [];
  return environments.flatMap((environment) => {
    const overrides = environment.serverConfig?.settings.projectSettingsOverrides;
    if (!overrides) return [];
    return Object.entries(overrides).flatMap(([projectId, entry]) =>
      scoped.some((key) => Object.hasOwn(entry, key))
        ? [{ environmentId: environment.environmentId, projectId: projectId as ProjectId }]
        : [],
    );
  });
}

export function planProjectOverridesClear(
  environments: readonly ScopedSettingsEnvironment[],
  entries: readonly ProjectOverrideEntry[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const { environmentId, projectId } of entries) {
    const environment = byId.get(environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") continue;
    const settings = environment.serverConfig.settings;
    const existing = writes.get(environmentId);
    writes.set(environmentId, {
      environmentId,
      label: environment.label,
      previous: settings,
      patch: {
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [projectId]: clearProjectSettingsOverrides(settings, projectId, keys),
        },
      },
    });
  }
  const serverWrites = [...writes.values()];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0 ? null : m(msg("Connect the environments to reset these overrides.")),
  };
}

export interface ScopedProjectContextPolicyState {
  readonly supportedCount: number;
  readonly totalConnectedCount: number;
  readonly isAggregate: boolean;
  readonly writableCount: number;
  readonly anySupported: boolean;
  readonly allSupported: boolean;
  readonly effective: ContextPolicy | undefined;
  readonly revision: string | undefined;
  readonly mixed: boolean;
  readonly hasAnyEffective: boolean;
  readonly hasUnstampedRaw: boolean;
  readonly unstampedRaw: ContextPolicy | undefined;
  readonly unstampedCheckoutLabels: readonly string[];
}

export function readScopedProjectContextPolicy(
  scope: ResolvedSettingsScope,
  connectedEnvironments: readonly ScopedSettingsEnvironment[],
): ScopedProjectContextPolicyState {
  if (scope.kind !== "project" && scope.kind !== "checkout") {
    return {
      supportedCount: 0,
      totalConnectedCount: 0,
      isAggregate: false,
      writableCount: 0,
      anySupported: false,
      allSupported: false,
      effective: undefined,
      revision: undefined,
      mixed: false,
      hasAnyEffective: false,
      hasUnstampedRaw: false,
      unstampedRaw: undefined,
      unstampedCheckoutLabels: [],
    };
  }
  const byId = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  const uniqueMembers: typeof scope.members extends readonly (infer M)[] ? M[] : never = [];
  const seenMemberKeys = new Set<string>();
  for (const member of scope.members) {
    const key = `${member.environmentId}:${member.id}`;
    if (seenMemberKeys.has(key)) continue;
    seenMemberKeys.add(key);
    uniqueMembers.push(member);
  }
  const checkoutLabels = formatProjectCheckoutLabels(
    uniqueMembers.map((member) => {
      const environment = byId.get(member.environmentId);
      return {
        environmentId: member.environmentId,
        projectId: member.id,
        environmentLabel: environment?.label ?? member.environmentLabel ?? member.environmentId,
        workspaceRoot: member.workspaceRoot,
        displayUrl: environment?.displayUrl ?? null,
      };
    }),
  );
  let totalConnectedCount = 0;
  const supportedEntries: Array<{
    readonly label: string;
    readonly stored: ReturnType<typeof readStoredProjectContextPolicy>;
  }> = [];
  for (const member of uniqueMembers) {
    const environment = byId.get(member.environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") continue;
    totalConnectedCount += 1;
    if (environment.serverConfig.environment?.capabilities?.projectContextPolicy !== true) continue;
    const key = `${member.environmentId}:${member.id}`;
    supportedEntries.push({
      label: checkoutLabels.get(key) ?? environment.label,
      stored: readStoredProjectContextPolicy(
        environment.serverConfig.settings.projectSettingsOverrides[member.id],
      ),
    });
  }
  const isAggregate = uniqueMembers.length > 1;
  const first = supportedEntries[0]?.stored;
  const mixed =
    first !== undefined &&
    supportedEntries.some(
      ({ stored }) =>
        !Equal.equals(stored.effective, first.effective) ||
        !Equal.equals(stored.unstampedRaw, first.unstampedRaw),
    );
  const unstampedEntries = supportedEntries.filter(
    ({ stored }) => stored.unstampedRaw !== undefined,
  );
  const unstamped = unstampedEntries[0]?.stored;
  const unstampedCheckoutLabels = unstampedEntries.map(({ label }) => label);
  return {
    supportedCount: supportedEntries.length,
    totalConnectedCount,
    isAggregate,
    writableCount: isAggregate
      ? supportedEntries.length - unstampedEntries.length
      : supportedEntries.length,
    anySupported: supportedEntries.length > 0,
    allSupported: totalConnectedCount > 0 && supportedEntries.length === totalConnectedCount,
    effective: first?.effective,
    revision: first?.revision,
    mixed,
    hasAnyEffective: supportedEntries.some(({ stored }) => stored.effective !== undefined),
    hasUnstampedRaw: unstamped !== undefined,
    unstampedRaw: unstamped?.unstampedRaw,
    unstampedCheckoutLabels,
  };
}

export function planScopedProjectContextPolicyPatch(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  contextPolicy: ContextPolicy | null,
) {
  if (scope.kind !== "project" && scope.kind !== "checkout") {
    return {
      clientPatch: {} as ClientSettingsPatch,
      hasClientWrite: false,
      serverWrites: [] as ScopedServerWrite[],
      unavailableReason: m(
        msg("Context policy defaults are saved per project, not environment-wide."),
      ),
    };
  }
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  const isAggregate = scope.members.length > 1;
  let connectedCount = 0;
  let skippedUnstampedCount = 0;
  for (const member of scope.members) {
    const environment = byId.get(member.environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") continue;
    connectedCount += 1;
    if (environment.serverConfig.environment?.capabilities?.projectContextPolicy !== true) continue;
    const settings = environment.serverConfig.settings;
    if (
      isAggregate &&
      readStoredProjectContextPolicy(settings.projectSettingsOverrides[member.id]).unstampedRaw !==
        undefined
    ) {
      skippedUnstampedCount += 1;
      continue;
    }
    const existing = writes.get(member.environmentId);
    writes.set(member.environmentId, {
      environmentId: member.environmentId,
      label: environment.label,
      previous: settings,
      patch: {
        projectContextDefaults: {
          ...existing?.patch.projectContextDefaults,
          [member.id]: { contextPolicy },
        },
      },
    });
  }
  const serverWrites = [...writes.values()];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0
        ? null
        : skippedUnstampedCount > 0
          ? m(
              msg(
                "Select an individual checkout to review, activate, or clear a hand-edited context policy.",
              ),
            )
          : connectedCount > 0
            ? m(msg("Update the selected environment to save a project context policy."))
            : m(msg("Connect the selected checkouts to save a project context policy.")),
  };
}

const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";
const WSURF_SECRET_FIELDS = new Set(secretSettingsFields(WsurfPreviewHostSettings));
const CLOUD_SPEECH_SECRET_FIELDS = new Set(secretSettingsFields(CloudSpeechCredentials));
const USAGE_LIMIT_SECRET_FIELDS = new Set(secretSettingsFields(UsageLimitSourceConfig));
const TEXT_GENERATOR_SECRET_FIELDS = new Set(secretSettingsFields(TextGeneratorConfig));

function isSecretSettingPath(path: readonly string[]): boolean {
  const [root, second, third] = path;
  if (path.length === 2 && second !== undefined) {
    if (root === "wsurfPreviewHost") return WSURF_SECRET_FIELDS.has(second);
    if (root === "cloudSpeechCredentials") return CLOUD_SPEECH_SECRET_FIELDS.has(second);
  }
  if (path.length === 3 && third !== undefined) {
    if (root === "usageLimitSources") return USAGE_LIMIT_SECRET_FIELDS.has(third);
    if (root === "textGenerators") return TEXT_GENERATOR_SECRET_FIELDS.has(third);
  }
  return false;
}

function writeWasDropped(
  value: unknown,
  before: unknown,
  saved: unknown,
  path: readonly string[],
): boolean {
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key), [...path, key]),
    );
  }
  // A replaced secret comes back as the same redaction marker as before, which is a saved write.
  if (
    isSecretSettingPath(path) &&
    typeof value === "string" &&
    value.trim().length > 0 &&
    saved === SECRET_REDACTED
  ) {
    return false;
  }
  const unchanged =
    typeof value === "string" && typeof before === "string"
      ? value.trim() === before
      : Equal.equals(value, before);
  return !unchanged && Equal.equals(saved, before);
}

/** Older servers silently drop unknown keys; report them so rows cannot stay mixed forever. */
function droppedSettingKeys(write: ScopedServerWrite, saved: ServerSettings | undefined) {
  if (saved === undefined) return [];
  return Object.entries(write.patch).flatMap(([key, value]) => {
    if (key === "projectContextDefaults" && isPlainObject(value)) {
      const savedOverrides = saved.projectSettingsOverrides;
      const dropped = Object.entries(value).some(([projectId, entry]) => {
        if (!isPlainObject(entry) || !("contextPolicy" in entry)) return false;
        const desired = entry.contextPolicy;
        const actual = savedOverrides[projectId as ProjectId];
        if (desired === null) {
          return actual?.contextPolicy !== undefined || actual?.contextPolicyRevision !== undefined;
        }
        return (
          !Equal.equals(actual?.contextPolicy, desired) ||
          actual?.contextPolicyRevision === undefined
        );
      });
      return dropped ? [key] : [];
    }
    return writeWasDropped(
      value,
      write.previous[key as keyof ServerSettings],
      saved[key as keyof ServerSettings],
      [key],
    )
      ? [key]
      : [];
  });
}

type ScopedSettingsPlan = ReturnType<typeof planScopedSettingsPatch>;

type ScopedSettingsPersistServer = (input: {
  environmentId: EnvironmentId;
  input: { patch: ServerSettingsPatch };
}) => Promise<{
  readonly _tag: "Success" | "Failure";
  readonly cause?: Cause.Cause<unknown>;
  readonly value?: ServerSettings;
}>;

export async function persistScopedSettingsPatch(
  plan: ScopedSettingsPlan,
  persistServer: ScopedSettingsPersistServer,
  persistClient: (patch: ClientSettingsPatch) => void,
) {
  return persistScopedSettingsPlan(
    plan,
    async (write) => ({
      write,
      result: await persistServer({
        environmentId: write.environmentId,
        input: { patch: write.patch },
      }),
    }),
    persistClient,
  );
}

const OWN_ECHO_LIMIT = 8;

/**
 * Project overrides are whole entries built from this client's copy of the settings, and that
 * copy hears about a save only when the server pushes it back. So saves to one environment run
 * one at a time, each planned as it starts from the newest settings this client holds: the
 * previous save's response, unless an independently changed copy has arrived.
 */
export function createScopedSettingsWriter(
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();
  return (
    environments: readonly ScopedSettingsEnvironment[],
    plan: (environments: readonly ScopedSettingsEnvironment[]) => ScopedSettingsPlan,
    persistServer: ScopedSettingsPersistServer,
    persistClient: (patch: ClientSettingsPatch) => void,
  ) =>
    persistScopedSettingsPlan(
      plan(environments),
      (planned) => {
        const { environmentId } = planned;
        const save = (queues.get(environmentId) ?? Promise.resolve()).then(async () => {
          const copy = readSettings(environmentId);
          const response = responses.get(environmentId);
          // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
          const isOwnEcho = (settings: ServerSettings) =>
            response?.saved.some((saved) => Equal.equals(saved, settings)) === true;
          const continues =
            copy !== null && response !== undefined && (response.copy === copy || isOwnEcho(copy));
          const settings = continues ? response.settings : copy;
          const replanned =
            settings === null ? null : plan(withSettings(environments, environmentId, settings));
          const write =
            replanned?.serverWrites.find((next) => next.environmentId === environmentId) ?? planned;
          const result = await persistServer({ environmentId, input: { patch: write.patch } });
          const savedCopy = readSettings(environmentId);
          if (result._tag === "Success" && result.value !== undefined && savedCopy !== null) {
            // A changed copy may be a newer remote push or the delayed echo of our previous save.
            if (
              savedCopy === copy ||
              Equal.equals(savedCopy, settings) ||
              Equal.equals(savedCopy, result.value) ||
              isOwnEcho(savedCopy)
            ) {
              responses.set(environmentId, {
                settings: result.value,
                copy: savedCopy,
                saved: [...(continues ? response.saved : []), result.value].slice(-OWN_ECHO_LIMIT),
              });
            } else {
              responses.delete(environmentId);
            }
          }
          return { write, result };
        });
        queues.set(
          environmentId,
          save.catch(() => undefined),
        );
        return save;
      },
      persistClient,
    );
}

function withSettings(
  environments: readonly ScopedSettingsEnvironment[],
  environmentId: EnvironmentId,
  settings: ServerSettings,
) {
  return environments.map((environment) =>
    environment.environmentId === environmentId && environment.serverConfig
      ? { ...environment, serverConfig: { ...environment.serverConfig, settings } }
      : environment,
  );
}

async function persistScopedSettingsPlan(
  plan: ScopedSettingsPlan,
  persistWrite: (write: ScopedServerWrite) => Promise<{
    readonly write: ScopedServerWrite;
    readonly result: Awaited<ReturnType<ScopedSettingsPersistServer>>;
  }>,
  persistClient: (patch: ClientSettingsPatch) => void,
) {
  if (plan.hasClientWrite) persistClient(plan.clientPatch);
  const results = await Promise.allSettled(plan.serverWrites.map(persistWrite));
  // A queued write is replanned before it is sent, so judge the write that was sent.
  const writes = results.map((result, index) =>
    result.status === "fulfilled" ? result.value.write : plan.serverWrites[index]!,
  );
  const saved = (index: number) => {
    const result = results[index];
    return (
      result?.status === "fulfilled" &&
      result.value.result._tag === "Success" &&
      droppedSettingKeys(writes[index]!, result.value.result.value).length === 0
    );
  };
  const failedEnvironments = writes.flatMap((environment, index) => {
    if (saved(index)) return [];
    const result = results[index];
    if (result?.status === "fulfilled" && result.value.result._tag === "Success") {
      return [
        {
          ...environment,
          message: m(msg("This environment does not support this setting. Update T3 Code on it.")),
        },
      ];
    }
    const error: unknown =
      result?.status === "rejected"
        ? result.reason
        : result?.status === "fulfilled" && result.value.result.cause
          ? Cause.squash(result.value.result.cause)
          : undefined;
    return [
      {
        ...environment,
        message:
          error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("The save failed. Try reconnecting and saving again.")),
      },
    ];
  });
  const savedEnvironments = writes.filter((_, index) => saved(index));
  return {
    failedEnvironments,
    savedEnvironments,
    savedEnvironmentCount: savedEnvironments.length,
  };
}
