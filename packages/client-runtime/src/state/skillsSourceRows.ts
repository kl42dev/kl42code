import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { ConnectSkillsActionRef } from "./connectRegistry.ts";
import type { SkillsSourceId, SkillsView } from "./skillsManager.ts";
import {
  ActivePromptSkillName,
  activePromptSkillKey,
  type ActivePromptCatalogCopy,
  type ActivePromptListSkillsResult,
  type ActivePromptReadSkillInput,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type SkillInventoryRow,
} from "@t3tools/contracts";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import { activePromptCatalogChoices } from "../providerSkills.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type {
  SkillsRowRef,
  SkillsRowView,
  SkillsSourceProgress,
  SkillsSourceStatus,
} from "./skillsManager.ts";
import type {
  ConnectSkillsContinuation,
  ConnectSkillsScopeRef,
  ConnectSkillsSpace,
} from "./connectRegistry.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import type {
  SkillsConnectSpaceLabel,
  SkillsCopyIdentity,
  SkillsTabCount,
} from "./skillsManagerTypes.ts";

export type Row = {
  readonly view: SkillsRowView;
  readonly search: string;
  readonly inventory?: SkillInventoryRow;
  readonly pinKey?: string;
  readonly legacy?: { copy: ActivePromptCatalogCopy; input: ActivePromptReadSkillInput };
  readonly localPackageName?: string | null;
  readonly package?: {
    readonly source: ConnectSkillsScopeRef;
    readonly packageId: LibraryPackageId;
    readonly spaceLabel: SkillsConnectSpaceLabel;
  };
};

export function connectSpaceLabel(
  scope: ConnectRegistryScope | null,
  displayName?: string,
): SkillsConnectSpaceLabel {
  if (scope === null) return { kind: "account" };
  if (scope === "private") return { kind: "personal" };
  if (scope === "team") return { kind: "legacy-team" };
  return displayName && displayName !== scope
    ? { kind: "team", displayName }
    : { kind: "unresolved-team" };
}

export function inventoryCopyIdentity(
  row: Row,
  ref: Extract<SkillsRowRef, { kind: "inventory" }>,
): SkillsCopyIdentity {
  return {
    name: row.view.name,
    provenance: row.inventory?.provenance ?? "held",
    copyId: ref.copyId,
    ...(row.legacy?.copy.path && { path: row.legacy.copy.path }),
  };
}
export const makeRow = (
  ref: SkillsRowRef,
  keys: readonly (string | null)[],
  name: string,
  description: string | null | undefined,
  badges: string[] = [],
  chips: SkillsRowView["chips"] = [],
): Row => ({
  view: {
    id: JSON.stringify([ref.kind, ...keys]),
    ref,
    name,
    description: description?.slice(0, 256).replace(/[\uD800-\uDBFF]$/u, "") || null,
    badges,
    chips,
    deliveryBadge: null,
  },
  search: [name, description?.slice(0, 256), ...keys].join("\n").toLowerCase(),
});
export type Head = Extract<ConnectSkillsContinuation, { kind: "head-skills" }>;
export type Lane = {
  rows: Row[];
  tail: Row[];
  shifted: number;
  stale?: true;
  cursor: string | null;
  heads: Map<LibraryPackageId, Head>;
  state: SkillsSourceStatus;
  progress: SkillsSourceProgress;
  stamp?: string;
  heldCatalog?: ActivePromptListSkillsResult;
  job?: AbortController;
};
export const lane = (): Lane => ({
  rows: [],
  tail: [],
  shifted: 0,
  cursor: null,
  heads: new Map(),
  state: "loading",
  progress: { mode: "skills", reason: null },
});
export const hasMore = (l: Lane) => Boolean(l.tail.length || l.heads.size || l.cursor);
export const isSkillName = Schema.is(ActivePromptSkillName);
export const WINDOW = 1000;

export function createSkillsLoadedCounts() {
  type Loaded = Extract<SkillsTabCount, { kind: "loaded" }>;
  const cached: Partial<
    Record<"library" | "connect", { rows: readonly (readonly Row[])[]; count: Loaded }>
  > = {};
  return (tab: "library" | "connect", lanes: readonly Lane[]): Loaded | null => {
    if (!lanes.length) {
      delete cached[tab];
      return null;
    }
    const previous = cached[tab];
    const more = lanes.some(hasMore) ? true : undefined;
    const sameRows =
      previous &&
      lanes.length === previous.rows.length &&
      lanes.every((lane, index) => lane.rows === previous.rows[index]);
    if (sameRows && previous.count.more === more) return previous.count;
    const rows = sameRows ? previous.rows : lanes.map((lane) => lane.rows);
    const value = sameRows
      ? previous.count.value
      : new Set(rows.flatMap((rows) => rows.map(({ view }) => view.id))).size;
    const count: Loaded = { kind: "loaded", value, ...(more && { more }) };
    cached[tab] = { rows, count };
    return count;
  };
}

const completeInventoryLane = (lane: Lane | undefined): lane is Lane =>
  lane !== undefined &&
  lane.state === "ready" &&
  !lane.stale &&
  !lane.job &&
  !hasMore(lane) &&
  lane.shifted === 0;

function exactDeliveryRows(lane: Lane, instanceId: ProviderInstanceId, pins: readonly string[]) {
  const catalog = lane.heldCatalog;
  if (lane.progress.mode === "held" && catalog) {
    if (
      !catalog.instances.some((instance) => instance.instanceId === instanceId) ||
      catalog.instances.some(({ status }) => status !== "ready" && status !== "unsupported")
    )
      return [];
    const choices = activePromptCatalogChoices({ pinned: pins, catalog, instanceId });
    const copies = new Map(
      choices.flatMap(({ pinned, name, delivery, copy }) =>
        pinned && copy && delivery === "elsewhere" ? [[activePromptSkillKey(name), copy.id]] : [],
      ),
    );
    return lane.rows.filter(
      ({ legacy, pinKey }) =>
        legacy && pinKey && copies.get(activePromptSkillKey(pinKey)) === legacy.copy.id,
    );
  }
  const inventory = lane.progress.inventory;
  if (
    inventory?.coverage !== "held" ||
    inventory.checkout === "worktree-missing" ||
    inventory.checkout === "held" ||
    !inventory.instances.some(
      (instance) =>
        instance.instanceId === instanceId &&
        (instance.status === "held" || instance.status === "unsupported"),
    ) ||
    inventory.instances.some(({ status }) => status === "stale" || status === "unavailable")
  )
    return [];
  const effective = new Set(pins.map(activePromptSkillKey));
  const own = new Set<string>();
  const winners = new Map<string, Row | null>();
  for (const row of lane.rows) {
    for (const observation of row.inventory?.observations ?? []) {
      if (observation.pinKey === null) continue;
      const key = activePromptSkillKey(observation.pinKey);
      if (!effective.has(key)) continue;
      if (observation.instanceId === instanceId) {
        if (observation.resolution === "winner" || observation.resolution === "disabled")
          own.add(key);
      } else if (
        observation.enabled &&
        observation.resolution === "winner" &&
        observation.foreignRank === 0
      ) {
        const previous = winners.get(key);
        if (previous === undefined) winners.set(key, row);
        else if (previous?.inventory?.copyId !== row.inventory?.copyId) winners.set(key, null);
      }
    }
  }
  const copyIds = new Set(
    [...winners].flatMap(([key, row]) =>
      row?.inventory?.kind === "file" &&
      row.inventory.identityMode === "canonical" &&
      row.inventory.state === "active" &&
      !own.has(key)
        ? [row.inventory.copyId]
        : [],
    ),
  );
  return lane.rows.filter(({ inventory }) => inventory && copyIds.has(inventory.copyId));
}

export type SkillsDeliveryRow = (row: SkillsRowView) => SkillsRowView;
const baseRow: SkillsDeliveryRow = (row) => row;

export function createSkillsDeliveryRows() {
  let cached:
    | {
        readonly rows: readonly Row[];
        readonly instanceId: ProviderInstanceId;
        readonly pins: readonly string[];
        readonly project: SkillsDeliveryRow;
      }
    | undefined;
  return (
    lane: Lane | undefined,
    instanceId: ProviderInstanceId | undefined,
    pins: readonly string[],
  ) => {
    if (!instanceId || !pins.length || !completeInventoryLane(lane)) {
      cached = undefined;
      return baseRow;
    }
    if (cached?.rows === lane.rows && cached.instanceId === instanceId && cached.pins === pins)
      return cached.project;
    const badges = new Map<SkillsRowView, SkillsRowView>(
      exactDeliveryRows(lane, instanceId, pins).map(({ view }) => [
        view,
        { ...view, deliveryBadge: "delivered-by-t3" },
      ]),
    );
    const project: SkillsDeliveryRow = (row) => badges.get(row) ?? row;
    cached = { rows: lane.rows, instanceId, pins, project };
    return project;
  };
}

export function reuseProjectedArray<A, B>(
  input: readonly A[],
  previous: readonly B[] | undefined,
  project: (value: A, previous: B | undefined) => B,
): readonly B[] {
  let next: B[] | undefined;
  for (let i = 0; i < input.length; i++) {
    const prior = previous?.[i];
    const value = project(input[i]!, prior);
    if (!next && (!previous || i >= previous.length || value !== prior))
      next = previous?.slice(0, i) ?? [];
    next?.push(value);
  }
  return (
    next ??
    (previous?.length === input.length ? previous : (previous?.slice(0, input.length) ?? []))
  );
}

export function pinKeysForRow(
  row: Row,
  driver?: ProviderDriverKind,
  instanceId?: ProviderInstanceId,
) {
  if (row.pinKey) return [row.pinKey];
  const observations = row.inventory?.observations ?? [];
  const keys = (items: typeof observations) => [
    ...new Map(
      items.flatMap(({ pinKey }) =>
        pinKey && isSkillName(pinKey) ? [[activePromptSkillKey(pinKey), pinKey] as const] : [],
      ),
    ).values(),
  ];
  const scoped = keys(
    observations.filter((o) => (driver ? o.driver === driver : o.instanceId === instanceId)),
  );
  return scoped.length ? scoped : keys(observations);
}

const inventoryKeys = new WeakMap<readonly Row[], ReadonlySet<string>>();
export function inventoryEvidence(l: Lane | undefined) {
  if (!completeInventoryLane(l) || l.progress.mode !== "skills") return null;
  const cached = inventoryKeys.get(l.rows);
  if (cached) return cached;
  const keys = new Set(
    l.rows.flatMap(
      (row) =>
        row.inventory?.observations.flatMap((o) =>
          o.pinKey ? [activePromptSkillKey(o.pinKey)] : [],
        ) ?? [],
    ),
  );
  inventoryKeys.set(l.rows, keys);
  return keys;
}

export function fileRecovery(
  l: Lane | undefined,
  auth: SkillsAuthority,
  ref: Extract<SkillsRowRef, { kind: "inventory" }>,
) {
  if (!l) return { reason: "unavailable" } as const;
  if (!l.job && l.state === "error") return { reason: "catalog-failed" } as const;
  if (
    l.job ||
    l.progress.inventory?.coverage === "partial-pending" ||
    (l.progress.mode === "held" && l.state === "partial")
  )
    return { reason: "catalog-pending" } as const;
  if (l.stale || l.state === "denied" || l.state === "unavailable")
    return { reason: "unavailable" } as const;
  const row = l.rows.find(
    ({ view }) =>
      view.ref.kind === "inventory" &&
      view.ref.copyId === ref.copyId &&
      view.ref.environmentId === ref.environmentId &&
      reuseUnchanged(ref.target, view.ref.target) === ref.target,
  );
  if (!row) return { reason: hasMore(l) ? "catalog-pending" : "missing-copy" } as const;
  if (
    !(row.legacy
      ? auth.allows("readActivePromptSkill", row.legacy.input)
      : auth.allows("readSkillInventoryFile", row.view.ref))
  )
    return { reason: "denied" } as const;
  return { reason: null, row } as const;
}

export function createSkillsLaneRows({
  lanes,
  read,
  exact,
  active,
  first,
}: {
  lanes: ReadonlyMap<SkillsSourceId, Lane>;
  read: () => SkillsView;
  exact: (ref: ConnectSkillsScopeRef) => unknown;
  active: (id: SkillsSourceId) => boolean;
  first: () => SkillsSourceId | undefined;
}) {
  let cached: ReadonlyMap<string, Row> = new Map();
  const overflowed = new Set<SkillsSourceId>();
  const rendered = new WeakMap<SkillsRowRef, Row>();
  const liveActions = new Map<ConnectSkillsActionRef, Row>();
  const indexedRows = new Map<SkillsSourceId, readonly Row[]>();
  let visibleRows: readonly Row[] = [];
  const actionRow = (ref: ConnectSkillsActionRef) =>
    exact(ref.source) ? liveActions.get(ref) : undefined;
  function mergeRows(left: Row, right: Row, prior?: Row) {
    if (right.view.ref.kind !== "connect") return right;
    const chips = [
      ...new Map(
        [...left.view.chips, ...right.view.chips].map((c) => [c.ref.source.scope, c]),
      ).values(),
    ];
    return prior &&
      chips.length === prior.view.chips.length &&
      chips.every((c, i) => c === prior.view.chips[i])
      ? prior
      : {
          ...right,
          view: {
            ...right.view,
            chips,
            ref: { ...right.view.ref, actions: chips.map((c) => c.ref) },
          },
        };
  }
  function remoteRows(row: SkillsRowView, scope?: ConnectRegistryScope) {
    const ids = scope ? [scope] : row.chips.map((chip) => chip.ref.source.scope);
    if (!ids.length) {
      const byId = [...lanes.values()]
        .flatMap((l) => l.rows)
        .find(
          (candidate) =>
            candidate.view.id === row.id && candidate.package && exact(candidate.package.source),
        );
      return byId;
    }
    const matches = ids.flatMap(
      (id) =>
        lanes
          .get(id)
          ?.rows.find(
            (r) => r.view.id === row.id && r.view.chips.some((chip) => exact(chip.ref.source)),
          ) ?? [],
    );
    const first = matches[0];
    return first && matches.slice(1).reduce((a, b) => mergeRows(a, b, cached.get(row.id)), first);
  }
  function row(ref: SkillsRowRef) {
    if (ref.kind !== "connect") {
      const l = lanes.get(ref.kind);
      return l && !l.stale ? l.rows.find((r) => r.view.ref === ref) : undefined;
    }
    const original = rendered.get(ref);
    if (!original) return;
    if (original.package && exact(original.package.source))
      return lanes.get(original.package.source.scope)?.rows.find((r) => r.view.ref === ref);
    if (original.view.chips.some(({ ref }) => actionRow(ref))) return original;
  }
  const query = () => read().query.trim().toLowerCase();
  function render() {
    overflowed.clear();
    const reindex =
      lanes.size !== indexedRows.size ||
      [...lanes].some(([id, lane]) => indexedRows.get(id) !== lane.rows);
    if (reindex) {
      liveActions.clear();
      indexedRows.clear();
    }
    const result = new Map<string, Row>();
    const q = query();
    const lead = first();
    const ordered = [...lanes].sort(([a], [b]) => Number(b === lead) - Number(a === lead));
    for (const [id, l] of ordered) {
      const visible = active(id);
      if (reindex) indexedRows.set(id, l.rows);
      for (const row of l.rows) {
        if (reindex) for (const chip of row.view.chips) liveActions.set(chip.ref, row);
        if (!visible) continue;
        if (q && !row.search.includes(q)) continue;
        const previous = result.get(row.view.id);
        if (!previous && result.size === WINDOW) {
          overflowed.add(id);
          continue;
        }
        result.set(row.view.id, previous ? mergeRows(previous, row, cached.get(row.view.id)) : row);
      }
    }
    cached = result;
    visibleRows = reuseProjectedArray([...result.values()], visibleRows, (row) => row);
    for (const row of visibleRows) rendered.set(row.view.ref, row);
  }
  const readRows = () => visibleRows;
  return {
    overflowed: (id: SkillsSourceId) => overflowed.has(id),
    render,
    readRows,
    rows() {
      render();
      return readRows();
    },
    row,
    actionRow,
    openRow(ref: SkillsRowRef) {
      const visible = ref.kind === "connect" ? rendered.get(ref) : undefined;
      return visible && cached.get(visible.view.id)?.view.ref === ref ? visible : row(ref);
    },
    live: (ref: ConnectSkillsActionRef) => Boolean(actionRow(ref)),
    rebound(previous: SkillsRowView, scope?: ConnectRegistryScope) {
      const { ref } = previous;
      if (ref.kind !== "connect" && lanes.get(ref.kind)?.stale) return undefined;
      if (ref.kind === "inventory")
        return lanes.get("inventory")?.rows.find((r) => r.view.id === previous.id);
      if (ref.kind === "local")
        return lanes.get("local")?.rows.find((r) => reuseUnchanged(ref, r.view.ref) === ref);
      return remoteRows(previous, scope);
    },
  };
}

export function laneStatus(
  id: SkillsSourceId,
  l: Lane,
  s: ConnectSkillsSpace | undefined,
  signedIn: boolean,
): SkillsSourceStatus {
  if (id === "local" || id === "inventory" || s?.status === "ready")
    return l.job ? "loading" : l.state;
  if (!s) return signedIn && id === "private" ? "loading" : "unavailable";
  if (s.status === "admission-refused") return "unavailable";
  return s.status === "idle" ? "loading" : s.status;
}
