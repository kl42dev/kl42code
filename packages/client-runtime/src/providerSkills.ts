import {
  activePromptSkillKey,
  activePromptSkillsByName,
  type EnvironmentId,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  type ProjectId,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ProviderInstanceId,
  type ProviderCapabilityInventory,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Atom } from "effect/reactivity";

import { deadlineStore } from "./clock.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

export type ProviderSkillSourceKind = "app" | "repo" | "project" | "personal" | "system" | "other";

// oMLX runs Claude Code; it is opt-in, so it has no placeholder when unconfigured.
const PROJECT_CAPABILITY_DRIVERS = ["codex", "claudeAgent", "omlx", "omp"] as const;
const PROJECT_CAPABILITY_LABELS = {
  codex: "Codex",
  claudeAgent: "Claude Code",
  omlx: "oMLX",
  omp: "OMP",
} as const;

export function projectCapabilityProviders(providers: ReadonlyArray<ServerProvider> | null) {
  if (providers === null) return [];

  return PROJECT_CAPABILITY_DRIVERS.flatMap((driver) => {
    const matches = providers.filter((provider) => provider.driver === driver);
    const label = PROJECT_CAPABILITY_LABELS[driver];
    const shown = matches.length > 0 || driver === "omlx" ? matches : [undefined];
    return shown.map((provider) => ({
      key: provider?.instanceId ?? `missing:${driver}`,
      label: provider?.displayName ?? label,
      provider,
    }));
  });
}

function observedSkillScope(scope: string | undefined): "environment" | "project" | "provider" {
  switch (scope?.trim().toLowerCase()) {
    case "user":
    case "personal":
    case "global":
    case "system":
    case "admin":
    case "managed":
      return "environment";
    case "repo":
    case "repository":
    case "project":
    case "workspace":
    case "local":
      return "project";
    default:
      return "provider";
  }
}

/** A machine catalog cannot establish what the selected project exposes. */
export function observedProjectSkills(provider: ServerProvider, cwd: string) {
  const snapshot = provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
  const complete = snapshot !== undefined && !isProviderWorkspaceSnapshotPending(snapshot);
  const machineCatalogLoaded =
    provider.catalogDigest === undefined || provider.loadedCatalogDigest === provider.catalogDigest;
  const skills = complete ? snapshot.skills : machineCatalogLoaded ? provider.skills : [];
  return {
    state: complete
      ? ("observed" as const)
      : snapshot
        ? ("pending" as const)
        : ("unobserved" as const),
    checkedAt: complete ? snapshot.checkedAt : machineCatalogLoaded ? provider.checkedAt : null,
    skills: skills.map((skill) => ({
      skill,
      // Pending snapshots may be machine fallbacks with a different cwd's project entries.
      scope:
        !skill.path.startsWith("omp:skill:") &&
        (complete || observedSkillScope(skill.scope) === "environment")
          ? observedSkillScope(skill.scope)
          : ("provider" as const),
      syntheticPath: skill.path.startsWith("omp:skill:"),
    })),
  };
}

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

export function dedupeProviderSkillsByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skill.name.trim().toLowerCase();
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu(
  skills: ReadonlyArray<ServerProviderSkill>,
  showSkillsInSlashMenu: boolean,
): ServerProviderSkill[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  visibleSkills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSlashCommand[] {
  const skillNames = new Set(visibleSkills.map((skill) => skill.name.trim().toLowerCase()));
  return slashCommands.filter((command) => !skillNames.has(command.name.trim().toLowerCase()));
}

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope">,
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path);
  if (normalizedPath.includes("/.codex/plugins/") || normalizedPath.includes("/.agents/plugins/")) {
    return "app";
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case "repo":
    case "repository":
      return "repo";
    case "project":
    case "workspace":
    case "local":
      return "project";
    case "user":
    case "personal":
      return "personal";
    case "system":
      return "system";
    case undefined:
    case "":
      return "other";
    default:
      return "other";
  }
}

function resolveProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string | null | undefined,
) {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

export function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProvider | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

export function resolveProviderSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["skills"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["slashCommands"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProvider,
  cwd: string | null | undefined,
): ServerProvider["models"] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.models ?? provider.models;
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  /**
   * When the last scan was requested. A request inside the TTL is not
   * repeated, so a client clock ahead of the server's cannot loop rescans.
   */
  readonly requestedAt: number | null;
  /** A failed scan is not retried before this time. */
  readonly retryNotBefore: number | null;
  /** Failed scans within the current request TTL. */
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  /** The server published a partial snapshot and is still discovering. */
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProvider | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = (previous.hadSnapshot && !hasSnapshot) || (previous.snapshotPending && !snapshot);
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  const refresh =
    (requestedAt === null || now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS) &&
    !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}

type WorkspaceSnapshotStatus = "absent" | "pending" | "complete";

function resolveWorkspaceSnapshotStatus(
  provider: ServerProvider | undefined,
  cwd: string,
): WorkspaceSnapshotStatus {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  if (!snapshot) return "absent";
  return isProviderWorkspaceSnapshotPending(snapshot) ? "pending" : "complete";
}

interface ProviderWorkspaceSnapshotRefreshTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

/**
 * Keeps one environment/provider/cwd workspace snapshot fresh while mounted:
 * reading scans when it is missing or stale, and refreshing re-checks (the
 * composer does as the user types). It owns the retry timer, so the timer dies
 * with the last subscriber.
 */
export function createProviderWorkspaceSnapshotRefreshAtomFamily(input: {
  readonly providers: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly refreshProviders: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly instanceId: ProviderInstanceId; readonly cwd: string };
    },
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}) {
  // Plain-object keys compare structurally (Effect `Equal`/`Hash`).
  const family = Atom.family((target: ProviderWorkspaceSnapshotRefreshTarget) => {
    const { environmentId, instanceId, cwd } = target;
    const key = `${environmentId}:${instanceId}:${cwd}`;
    const findProvider = (providers: ReadonlyArray<ServerProvider> | null) =>
      providers?.find((provider) => provider.instanceId === instanceId);
    const statusAtom = Atom.make((get) =>
      resolveWorkspaceSnapshotStatus(findProvider(get(input.providers(environmentId))), cwd),
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-status:${key}`));
    type Update = (
      state: ProviderWorkspaceSnapshotRefreshState,
    ) => ProviderWorkspaceSnapshotRefreshState;
    const refreshAtom: Atom.Writable<ProviderWorkspaceSnapshotRefreshState, Update> = Atom.writable(
      (get): ProviderWorkspaceSnapshotRefreshState => {
        get(statusAtom);
        // `once`: unrelated provider updates must not trigger a check.
        const provider = findProvider(get.once(input.providers(environmentId)));
        // @effect-diagnostics-next-line globalDate:off
        const now = Date.now();
        const previous = get.self<ProviderWorkspaceSnapshotRefreshState>();
        const plan = planProviderWorkspaceSnapshotRefresh(
          previous._tag === "Some" ? previous.value : initialProviderWorkspaceSnapshotRefreshState,
          provider,
          cwd,
          now,
        );
        if (plan.recheckAt !== null) {
          get.addFinalizer(deadlineStore(plan.recheckAt).subscribe(() => get.refreshSelf()));
        }
        if (!plan.refresh) return plan.state;
        const registry = get.registry;
        // Outlives this build on purpose: a rebuild must not drop the retry.
        // Once nothing subscribes, the retry state dies with the node; writing
        // would recreate and rebuild it, which scans again with no subscriber.
        const retry = (cooldownMs?: number) => {
          const node = registry.getNodes().get(refreshAtom);
          if (node === undefined || node.canBeRemoved) return;
          registry.set(refreshAtom, (state) =>
            // @effect-diagnostics-next-line globalDate:off
            failProviderWorkspaceSnapshotRefresh(state, now, Date.now(), cooldownMs),
          );
        };
        const retryLater = () => retry();
        void runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { instanceId, cwd } },
          { reportFailure: false },
        ).then((result) => {
          const refreshedProvider =
            result._tag === "Success" ? findProvider(result.value.providers) : undefined;
          const snapshot =
            refreshedProvider && resolveProviderWorkspaceSnapshot(refreshedProvider, cwd);
          // A new server timestamp proves progress even when the client clock is ahead.
          // @effect-diagnostics-next-line globalDate:off
          const completedAt = Date.now();
          const refreshed =
            hasCompleteProviderWorkspaceSnapshot(refreshedProvider, cwd) &&
            (hasCurrentProviderWorkspaceSnapshot(refreshedProvider, cwd, completedAt) ||
              snapshot?.checkedAt !==
                (provider && resolveProviderWorkspaceSnapshot(provider, cwd))?.checkedAt);
          if (!refreshed) return retryLater();
          // A reply is dropped when the provider changed while it was in flight, such as a
          // SessionStart rescan; ask again at once for the snapshot that change produced.
          const held = findProvider(registry.get(input.providers(environmentId)));
          if (!hasCompleteProviderWorkspaceSnapshot(held, cwd)) retry(0);
        }, retryLater);
        return plan.state;
      },
      (ctx, update: Update) => {
        ctx.setSelf(update(ctx.get(refreshAtom)));
        ctx.refreshSelf();
      },
    ).pipe(Atom.withLabel(`provider-workspace-snapshot-refresh:${key}`));
    return refreshAtom;
  });
  return (
    target: ProviderWorkspaceSnapshotRefreshTarget,
  ): Atom.Atom<ProviderWorkspaceSnapshotRefreshState> =>
    family({ environmentId: target.environmentId, instanceId: target.instanceId, cwd: target.cwd });
}

export interface ActivePromptChoice {
  readonly name: string;
  readonly description: string | undefined;
  readonly path: string | undefined;
  readonly scope: string | undefined;
  readonly pinned: boolean;
  /** False for a pinned name the provider no longer lists here; the server skips it. */
  readonly available: boolean;
}

export type ActivePromptsInheritanceSource = "thread" | "project" | "environment" | "none";

export interface EffectiveActivePrompts {
  readonly effective: ReadonlyArray<string>;
  readonly hasThreadOverride: boolean;
  readonly source: ActivePromptsInheritanceSource;
  readonly inheritedDefaults: ReadonlyArray<string>;
  readonly defaultSource: "project" | "environment";
  readonly projectOverride: ReadonlyArray<string> | undefined;
  readonly environmentDefaults: ReadonlyArray<string>;
}

const EMPTY_ACTIVE_PROMPTS: ReadonlyArray<string> = [];

/**
 * Resolves the active prompts effective on a thread together with where they come from
 * (custom thread override vs inherited project default vs inherited environment default).
 */
export function resolveEffectiveActivePrompts(input: {
  readonly threadPins: ReadonlyArray<string> | undefined;
  readonly serverSettings: ServerSettings | undefined;
  readonly projectId: ProjectId | null;
}): EffectiveActivePrompts {
  const environmentDefaults =
    input.serverSettings?.defaultActivePromptSkills ?? EMPTY_ACTIVE_PROMPTS;
  const projectOverride =
    input.serverSettings !== undefined && input.projectId !== null
      ? input.serverSettings.projectSettingsOverrides[input.projectId]?.defaultActivePromptSkills
      : undefined;
  const resolved =
    input.serverSettings !== undefined
      ? resolveProjectSettings(input.serverSettings, input.projectId)
      : null;
  const inheritedDefaults = resolved?.settings.defaultActivePromptSkills ?? environmentDefaults;
  const defaultSource: "project" | "environment" =
    resolved?.sources.defaultActivePromptSkills === "project" ? "project" : "environment";
  const hasThreadOverride = input.threadPins !== undefined;
  const effective = hasThreadOverride ? input.threadPins : inheritedDefaults;
  const source: ActivePromptsInheritanceSource = hasThreadOverride
    ? "thread"
    : inheritedDefaults.length === 0
      ? "none"
      : defaultSource;
  return {
    effective,
    hasThreadOverride,
    source,
    inheritedDefaults,
    defaultSource,
    projectOverride,
    environmentDefaults,
  };
}

/**
 * The providers an active prompts manager can list skills for, and the one it opens on: a
 * thread's own provider, else the provider new threads in the project start with, as launch picks it.
 */
export function resolveActivePromptsManagerProviders(input: {
  readonly threadInstanceId: ProviderInstanceId | undefined;
  readonly chosenInstanceId: ProviderInstanceId | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly serverSettings: ServerSettings | undefined;
  readonly projectId: ProjectId | null;
}): {
  readonly available: ReadonlyArray<ServerProvider>;
  readonly provider: ServerProvider | undefined;
} {
  const available = input.providers.filter(
    (candidate) =>
      candidate.enabled &&
      (input.serverSettings === undefined ||
        resolveProjectProviderInstanceEnabled(
          input.serverSettings,
          input.projectId,
          candidate.instanceId,
        )),
  );
  if (input.threadInstanceId !== undefined) {
    return {
      available,
      provider: input.providers.find(
        (candidate) => candidate.instanceId === input.threadInstanceId,
      ),
    };
  }
  const projectDefault =
    input.serverSettings === undefined
      ? undefined
      : resolveProjectSettings(input.serverSettings, input.projectId).settings.defaultModelSelection
          ?.instanceId;
  const find = (instanceId: ProviderInstanceId | undefined) =>
    instanceId === undefined
      ? undefined
      : available.find((candidate) => candidate.instanceId === instanceId);
  return {
    available,
    provider: find(input.chosenInstanceId) ?? find(projectDefault) ?? available[0],
  };
}

/** Pinned skills first, in pin order and including ones the provider dropped, then the rest. */
export function activePromptChoices(
  pinned: ReadonlyArray<string>,
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ActivePromptChoice> {
  const byName = activePromptSkillsByName(skills);
  const enabled = [...byName.values()];
  const pinnedKeys = new Set(pinned.map(activePromptSkillKey));
  const describe = (skill: ServerProviderSkill | undefined) =>
    skill?.shortDescription ?? skill?.description;
  return [
    ...pinned.map((name) => {
      const skill = byName.get(activePromptSkillKey(name));
      return {
        name,
        description: describe(skill),
        path: skill?.path,
        scope: skill?.scope,
        pinned: true,
        available: skill !== undefined,
      };
    }),
    ...enabled
      .filter((skill) => !pinnedKeys.has(activePromptSkillKey(skill.name)))
      .map((skill) => ({
        name: skill.name,
        description: describe(skill),
        path: skill.path,
        scope: skill.scope,
        pinned: false,
        available: true,
      })),
  ];
}

export function toggleActivePrompt(
  pinned: ReadonlyArray<string>,
  name: string,
): ReadonlyArray<string> {
  const key = activePromptSkillKey(name);
  return pinned.some((candidate) => activePromptSkillKey(candidate) === key)
    ? pinned.filter((candidate) => activePromptSkillKey(candidate) !== key)
    : [...pinned, name];
}

export function observedProjectCapabilities(
  inventory: ProviderCapabilityInventory | undefined,
  connected: boolean,
  nowMs: number,
) {
  return (["mcp", "plugins"] as const).map((kind) => {
    const observation = inventory?.[kind];
    return {
      kind,
      coverage: observation?.coverage ?? "unknown",
      authority: observation?.authority ?? "none",
      sessionId: observation?.sessionId,
      checkedAt: observation?.checkedAt ?? null,
      stale:
        observation?.checkedAt != null &&
        (!connected ||
          !Number.isFinite(Date.parse(observation.checkedAt)) ||
          nowMs - Date.parse(observation.checkedAt) >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS),
      entries: [
        ...new Map(
          (observation?.entries ?? []).map((entry) => [`${entry.name}:${entry.scope}`, entry]),
        ).values(),
      ],
    };
  });
}
