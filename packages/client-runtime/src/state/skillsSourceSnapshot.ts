import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import type { ConnectSkillsScopeRef, ConnectSkillsSnapshot } from "./connectRegistry.ts";
import type { SkillsSourceId, SkillsSourceProgress, SkillsSourceStatus } from "./skillsManager.ts";
import {
  skillCapability,
  type SkillsManagerSnapshot,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import {
  connectSpaceLabel,
  laneStatus,
  type createSkillsLoadedCounts,
  type Lane,
} from "./skillsSourceRows.ts";

type Reason = SkillsUnavailable | null;

export function localPackageFilterReason(
  status: SkillsSourceStatus | undefined,
  hasTarget: boolean,
  surfaceReason: Reason,
): Reason {
  return (
    surfaceReason ??
    (status === "denied"
      ? "denied"
      : !hasTarget
        ? "needs-project"
        : status === "unavailable"
          ? "unsupported"
          : null)
  );
}

export function projectSkillsSources({
  lanes,
  shared,
  teams,
  filter,
  initialWindow,
  hasTarget,
  active,
  continuationReason,
  surfaceReason,
  connectReason,
  scopeReason,
  loadedCount,
  canCountLocal,
}: {
  lanes: ReadonlyMap<SkillsSourceId, Lane>;
  shared: ConnectSkillsSnapshot | undefined;
  teams: readonly ConnectRegistryScope[];
  filter: LibraryPackageId | null;
  initialWindow: number;
  hasTarget: boolean;
  active: (id: SkillsSourceId) => boolean;
  continuationReason: (id: SkillsSourceId) => Reason;
  surfaceReason: Reason;
  connectReason: () => Reason;
  scopeReason: (ref: ConnectSkillsScopeRef) => Reason;
  loadedCount: ReturnType<typeof createSkillsLoadedCounts>;
  canCountLocal: (lane: Lane) => boolean;
}) {
  const progress: Partial<Record<SkillsSourceId, SkillsSourceProgress>> = {};
  let window = initialWindow;
  const sources = [...lanes].map(([id, lane]) => {
    const shown = active(id);
    if (shown) window = Math.max(window, lane.shifted);
    const space = shared?.spaces.find(({ ref }) => ref.scope === id);
    progress[id] = space?.error ? { ...lane.progress, reason: space.error } : lane.progress;
    const status = laneStatus(id, lane, space, Boolean(shared?.account));
    const continuation = skillCapability(continuationReason(id));
    return {
      id,
      status,
      label: space?.displayName ?? id,
      spaceLabel:
        id === "inventory" || id === "local" ? null : connectSpaceLabel(id, space?.displayName),
      hasMore: continuation.enabled,
      stale: lane.stale === true || space?.stale === true,
      active: shown,
      continuation,
      retry: skillCapability(
        surfaceReason ??
          (lane.job
            ? "busy"
            : id === "local" || id === "inventory"
              ? status === "unavailable"
                ? hasTarget
                  ? "unavailable"
                  : "needs-project"
                : status === "denied"
                  ? "denied"
                  : null
              : (connectReason() ?? (space ? null : "unavailable"))),
      ),
    } as const;
  });
  const local = lanes.get("local");
  const apply = skillCapability(localPackageFilterReason(local?.state, hasTarget, surfaceReason));
  const observed = (lane: Lane) =>
    !lane.stale &&
    (lane.state === "ready" ||
      lane.state === "partial" ||
      lane.state === "truncated" ||
      (lane.state === "error" && lane.rows.length > 0));
  const connectLanes = (shared?.spaces ?? []).flatMap(({ ref, first }) => {
    if (surfaceReason || !first || scopeReason(ref)) return [];
    const lane = lanes.get(ref.scope);
    return lane && observed(lane) ? [lane] : [];
  });
  return {
    window,
    counts: {
      library: loadedCount(
        "library",
        !surfaceReason && local && observed(local) && canCountLocal(local) ? [local] : [],
      ),
      connect: loadedCount("connect", connectLanes),
    },
    localPackageFilter: filter,
    localPackageFilterEdit:
      filter !== null || active("local") || local?.progress.reason === "index-too-large"
        ? { applied: filter, apply, clear: filter === null ? null : apply }
        : null,
    teamScopes: teams,
    sources,
    sourceProgress: progress,
    teams: (shared?.spaces ?? []).map(
      ({ ref, displayName, role, status, stale }): SkillsManagerSnapshot["teams"][number] => ({
        ref,
        displayName,
        spaceLabel: connectSpaceLabel(ref.scope, displayName),
        role,
        status,
        stale,
        selected: ref.scope === "private" || teams.includes(ref.scope),
        select: skillCapability(
          ref.scope === "private" ? "not-applicable" : (surfaceReason ?? connectReason()),
        ),
        tools: skillCapability(surfaceReason ?? scopeReason(ref)),
        publish: skillCapability("needs-detail"),
      }),
    ),
    teamsStatus: shared?.teamsStatus ?? ("idle" as const),
    teamDirectoryRetry:
      shared?.teamsStatus === "error" ? skillCapability(surfaceReason ?? connectReason()) : null,
  };
}
