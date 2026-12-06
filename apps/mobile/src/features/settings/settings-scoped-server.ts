import {
  formatProjectCheckoutLabels,
  readStoredProjectContextPolicy,
} from "@t3tools/client-runtime/state/threads";
import {
  isManagedSettingPath,
  isNullableProjectSettingsOverride,
  isSecretReference,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ContextPolicy,
  type EnvironmentId,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";

import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { SettingsTarget } from "./settings-environment-filter";

export interface ScopedMobileSettingsTarget {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: ReturnType<typeof resolveProjectSettings>["sources"];
}

/**
 * "Managed by <organization>." when any target's policy locks `path`: the server refuses the
 * whole write then, so the control is managed for the selection.
 */
export function managedSettingReason(
  targets: readonly ScopedMobileSettingsTarget[],
  paths: readonly string[],
  resolve: MessageResolver = m,
): string | undefined {
  const policy = targets
    .map((target) => target.environment.serverConfig.managedPolicy)
    .find((candidate) => paths.some((path) => isManagedSettingPath(candidate, path)));
  return policy === undefined
    ? undefined
    : resolve(msg("Managed by {organization}.", { organization: policy.organization }));
}

export function resolveMobileSettingsTargets(
  environments: readonly SettingsTarget[],
  members: readonly { readonly environmentId: EnvironmentId; readonly id: ProjectId }[] | null,
): readonly ScopedMobileSettingsTarget[] {
  if (members === null) {
    return environments.map((environment) => ({
      environment,
      projectId: null,
      ...resolveProjectSettings(environment.serverConfig.settings, null),
    }));
  }
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  return members.flatMap((member) => {
    const environment = byId.get(member.environmentId);
    if (!environment) return [];
    return [
      {
        environment,
        projectId: member.id,
        ...resolveProjectSettings(environment.serverConfig.settings, member.id),
      },
    ];
  });
}

export function mobileSettingsTargetEnvironments(
  environments: readonly SettingsTarget[],
  targets: readonly ScopedMobileSettingsTarget[],
) {
  const ids = new Set(targets.map(({ environment }) => environment.environmentId));
  return environments.filter(({ environmentId }) => ids.has(environmentId));
}

export function planMobileScopedSettingsPatch(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  if (!projectSelected) {
    return targets.map((target) => ({ environmentId: target.environment.environmentId, patch }));
  }
  const keys = Object.keys(patch);
  if (
    keys.some(
      (key) => !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey),
    )
  )
    return [];
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const current =
      target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId] ?? {};
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (
        value === null &&
        !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
      ) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = next;
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}

export function uniformMobileSetting<K extends keyof ServerSettings>(
  targets: readonly Pick<ScopedMobileSettingsTarget, "settings">[],
  key: K,
): ServerSettings[K] | null {
  const reference = targets[0];
  if (!reference) return null;
  const value = reference.settings[key];
  return targets.every((target) => target.settings[key] === value) ? value : null;
}

export function planMobileScopedSettingsClear(
  targets: readonly ScopedMobileSettingsTarget[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const writes = new Map<EnvironmentId, Record<string, unknown>>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const overrides = writes.get(target.environment.environmentId) ?? {};
    overrides[target.projectId] = clearProjectSettingsOverrides(
      target.environment.serverConfig.settings,
      target.projectId,
      keys,
    );
    writes.set(target.environment.environmentId, overrides);
  }
  return [...writes].map(([environmentId, projectSettingsOverrides]) => ({
    environmentId,
    patch: { projectSettingsOverrides } as ServerSettingsPatch,
  }));
}

/** Stable key for the exact set of destination environments so secret drafts never outlive a switch. */
export function mobileTargetEnvironmentIdsKey(
  targets: readonly Pick<ScopedMobileSettingsTarget, "environment">[],
): string {
  return JSON.stringify(
    [...new Set(targets.map((target) => target.environment.environmentId))].sort(),
  );
}

export function summarizeMobileWsurfPreviewHost(
  targets: readonly Pick<ScopedMobileSettingsTarget, "settings">[],
) {
  const reference = targets[0] ?? null;
  const enabled =
    reference === null
      ? null
      : targets.every(
            (entry) =>
              entry.settings.wsurfPreviewHost.enabled ===
              reference.settings.wsurfPreviewHost.enabled,
          )
        ? reference.settings.wsurfPreviewHost.enabled
        : null;
  const access =
    reference === null
      ? null
      : targets.every(
            (entry) =>
              entry.settings.wsurfPreviewHost.access === reference.settings.wsurfPreviewHost.access,
          )
        ? reference.settings.wsurfPreviewHost.access
        : null;
  const referenceToken = reference?.settings.wsurfPreviewHost.pairingToken ?? "";
  const tokenConfigured =
    reference !== null && (isSecretReference(referenceToken) || referenceToken.trim().length > 0);
  const tokenProvider = isSecretReference(referenceToken) ? referenceToken.provider : undefined;
  const hasAnyToken = targets.some((entry) => {
    const token = entry.settings.wsurfPreviewHost.pairingToken;
    return isSecretReference(token) || token.trim().length > 0;
  });
  const tokenMixed =
    targets.length > 1 &&
    targets.some(
      (entry) => !Equal.equals(entry.settings.wsurfPreviewHost.pairingToken, referenceToken),
    );
  return {
    enabled,
    access,
    tokenConfigured,
    tokenProvider,
    hasAnyToken,
    tokenMixed,
  };
}

export interface MobileProjectContextPolicyMember {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot?: string | null;
  readonly environmentLabel?: string | null;
  readonly displayUrl?: string | null;
}

export interface MobileProjectContextPolicyScope {
  readonly projectKey: string;
  readonly members: readonly MobileProjectContextPolicyMember[];
}

export interface MobileProjectContextPolicyState {
  readonly supportedCount: number;
  readonly totalCount: number;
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

export interface MobileProjectContextPolicyWarningCheckout {
  readonly projectKey: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly online: boolean;
  readonly openable: boolean;
}

function deduplicateScopeMembers(
  members: readonly MobileProjectContextPolicyMember[],
): readonly MobileProjectContextPolicyMember[] {
  const unique: MobileProjectContextPolicyMember[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    const key = `${member.environmentId}:${member.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(member);
  }
  return unique;
}

function resolveProjectContextPolicyEntries(
  targets: readonly ScopedMobileSettingsTarget[],
  scope: MobileProjectContextPolicyScope,
) {
  const uniqueMembers = deduplicateScopeMembers(scope.members);
  const memberByKey = new Map(
    uniqueMembers.map((member) => [`${member.environmentId}:${member.id}`, member]),
  );
  const projectTargets: Array<{
    readonly key: string;
    readonly target: ScopedMobileSettingsTarget & { readonly projectId: ProjectId };
    readonly member: MobileProjectContextPolicyMember;
  }> = [];
  const seenTargets = new Set<string>();
  for (const target of targets) {
    if (target.projectId === null) continue;
    const key = `${target.environment.environmentId}:${target.projectId}`;
    if (seenTargets.has(key)) continue;
    const member = memberByKey.get(key);
    if (member === undefined) continue;
    seenTargets.add(key);
    projectTargets.push({
      key,
      target: target as ScopedMobileSettingsTarget & { readonly projectId: ProjectId },
      member,
    });
  }
  return {
    uniqueMembers,
    projectTargets,
    isAggregate: uniqueMembers.length > 1,
  };
}

export function readMobileProjectContextPolicyState(
  targets: readonly ScopedMobileSettingsTarget[],
  scope: MobileProjectContextPolicyScope | null,
): MobileProjectContextPolicyState {
  if (scope === null) {
    return {
      supportedCount: 0,
      totalCount: 0,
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
  const { uniqueMembers, projectTargets, isAggregate } = resolveProjectContextPolicyEntries(
    targets,
    scope,
  );
  const targetEnvironmentById = new Map(
    projectTargets.map(({ target }) => [target.environment.environmentId, target.environment]),
  );
  const checkoutLabels = formatProjectCheckoutLabels(
    uniqueMembers.map((member) => {
      const environment = targetEnvironmentById.get(member.environmentId);
      return {
        environmentId: member.environmentId,
        projectId: member.id,
        environmentLabel: environment?.label ?? member.environmentLabel ?? member.environmentId,
        workspaceRoot: member.workspaceRoot,
        displayUrl: environment?.displayUrl ?? member.displayUrl ?? null,
      };
    }),
  );
  const supportedEntries = projectTargets
    .filter(
      ({ target }) =>
        target.environment.serverConfig.environment.capabilities.projectContextPolicy === true,
    )
    .map(({ key, target }) => ({
      label:
        checkoutLabels.get(key) ?? target.environment.label ?? target.environment.environmentId,
      stored: readStoredProjectContextPolicy(
        target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId],
      ),
    }));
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
    totalCount: projectTargets.length,
    isAggregate,
    writableCount: isAggregate
      ? supportedEntries.length - unstampedEntries.length
      : supportedEntries.length,
    anySupported: supportedEntries.length > 0,
    allSupported: projectTargets.length > 0 && supportedEntries.length === projectTargets.length,
    effective: first?.effective,
    revision: first?.revision,
    mixed,
    hasAnyEffective: supportedEntries.some(({ stored }) => stored.effective !== undefined),
    hasUnstampedRaw: unstamped !== undefined,
    unstampedRaw: unstamped?.unstampedRaw,
    unstampedCheckoutLabels,
  };
}

export function planMobileProjectContextPolicyPatch(
  targets: readonly ScopedMobileSettingsTarget[],
  scope: MobileProjectContextPolicyScope | null,
  contextPolicy: ContextPolicy | null,
): readonly {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}[] {
  if (scope === null) return [];
  const { projectTargets, isAggregate } = resolveProjectContextPolicyEntries(targets, scope);
  const writes = new Map<
    EnvironmentId,
    Record<ProjectId, { readonly contextPolicy: ContextPolicy | null }>
  >();
  for (const { target } of projectTargets) {
    if (target.environment.serverConfig.environment.capabilities.projectContextPolicy !== true) {
      continue;
    }
    if (
      isAggregate &&
      readStoredProjectContextPolicy(
        target.environment.serverConfig.settings.projectSettingsOverrides[target.projectId],
      ).unstampedRaw !== undefined
    ) {
      continue;
    }
    const defaults = writes.get(target.environment.environmentId) ?? {};
    defaults[target.projectId] = { contextPolicy };
    writes.set(target.environment.environmentId, defaults);
  }
  return [...writes].map(([environmentId, projectContextDefaults]) => ({
    environmentId,
    patch: { projectContextDefaults } as ServerSettingsPatch,
  }));
}

interface MobileKnownEnvironmentForWarning {
  readonly environmentId: EnvironmentId;
  readonly label?: string | null;
  readonly displayUrl?: string | null;
  readonly connection?: { readonly phase: string };
  readonly serverConfig?: {
    readonly settings: ServerSettings;
    readonly environment?: {
      readonly capabilities?: { readonly projectContextPolicy?: boolean };
    };
  } | null;
}

/**
 * Lists aggregate checkouts that have an unstamped hand-edited context policy so the mobile
 * warning can open connected ones directly and show offline ones as disabled.
 */
export function planMobileProjectContextPolicyWarningCheckouts(
  targets: readonly ScopedMobileSettingsTarget[],
  scope: MobileProjectContextPolicyScope | null,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  knownEnvironments: readonly MobileKnownEnvironmentForWarning[] = [],
): readonly MobileProjectContextPolicyWarningCheckout[] {
  if (scope === null) return [];
  const { uniqueMembers, projectTargets, isAggregate } = resolveProjectContextPolicyEntries(
    targets,
    scope,
  );
  if (!isAggregate) return [];
  const targetByKey = new Map(projectTargets.map(({ key, target }) => [key, target]));
  const knownById = new Map(
    knownEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  const checkoutLabels = formatProjectCheckoutLabels(
    uniqueMembers.map((member) => {
      const key = `${member.environmentId}:${member.id}`;
      const targetEnv = targetByKey.get(key)?.environment;
      const knownEnv = knownById.get(member.environmentId);
      return {
        environmentId: member.environmentId,
        projectId: member.id,
        environmentLabel:
          targetEnv?.label ?? knownEnv?.label ?? member.environmentLabel ?? member.environmentId,
        workspaceRoot: member.workspaceRoot,
        displayUrl: targetEnv?.displayUrl ?? knownEnv?.displayUrl ?? member.displayUrl ?? null,
      };
    }),
  );
  const checkouts: MobileProjectContextPolicyWarningCheckout[] = [];
  for (const member of uniqueMembers) {
    const key = `${member.environmentId}:${member.id}`;
    const target = targetByKey.get(key);
    const knownEnv = knownById.get(member.environmentId);
    const config = target?.environment.serverConfig ?? knownEnv?.serverConfig ?? null;
    if (config?.environment?.capabilities?.projectContextPolicy !== true) continue;
    const stored = readStoredProjectContextPolicy(
      config.settings.projectSettingsOverrides[member.id],
    );
    if (stored.unstampedRaw === undefined) continue;
    const online =
      connectedEnvironmentIds.has(member.environmentId) &&
      (knownEnv?.connection === undefined || knownEnv.connection.phase === "connected");
    checkouts.push({
      projectKey: scope.projectKey,
      environmentId: member.environmentId,
      projectId: member.id,
      label:
        checkoutLabels.get(key) ??
        target?.environment.label ??
        knownEnv?.label ??
        member.environmentLabel ??
        member.environmentId,
      online,
      openable: online,
    });
  }
  return checkouts;
}
