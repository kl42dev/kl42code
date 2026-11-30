import {
  ActivePromptSkillName,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type ActivePromptCatalogCopy,
  type ActivePromptReadSkillInput,
  type SkillInventoryRow,
  type SkillInventoryTarget,
} from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import { activePromptCopyInstance, localActivePromptCatalog } from "../providerSkills.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type {
  SkillsSourceId,
  SkillsRowView,
  SkillsRowRef,
  SkillsSourceProgress,
  SkillsSourceStatus,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsView,
} from "./skillsManager.ts";
import type {
  ConnectSkillsActionRef,
  ConnectSkillsChunk,
  ConnectSkillsContinuation,
  ConnectSkillsStore,
  ConnectSkillsSpace,
  ConnectSkillsScopeRef,
  ConnectSkillsObservation,
} from "./connectRegistry.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type Row = {
  readonly view: SkillsRowView;
  readonly search: string;
  readonly inventory?: SkillInventoryRow;
  readonly legacy?: { copy: ActivePromptCatalogCopy; input: ActivePromptReadSkillInput };
  readonly package?: { source: ConnectSkillsScopeRef; packageId: LibraryPackageId };
};
const makeRow = (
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
  },
  search: [name, description?.slice(0, 256), ...keys].join("\n").toLowerCase(),
});
type Head = Extract<ConnectSkillsContinuation, { kind: "head-skills" }>;
type Lane = {
  rows: Row[];
  tail: Row[];
  shifted: number;
  stale?: true;
  cursor: string | null;
  heads: Map<LibraryPackageId, Head>;
  state: SkillsSourceStatus;
  progress: SkillsSourceProgress;
  stamp?: string;
  job?: AbortController;
};
const lane = (): Lane => ({
  rows: [],
  tail: [],
  shifted: 0,
  cursor: null,
  heads: new Map(),
  state: "loading",
  progress: { mode: "skills", reason: null },
});
const hasMore = (l: Lane) => Boolean(l.tail.length || l.heads.size || l.cursor);
const isSkillName = Schema.is(ActivePromptSkillName);
const WINDOW = 1000;
export const failure = (e: unknown) => {
  if (typeof e !== "object" || e === null) return "operation-failed";
  for (const key of ["reason", "error", "code"] as const) {
    const value = (e as Partial<Record<typeof key, unknown>>)[key];
    if (typeof value === "string") return value;
  }
  return "operation-failed";
};
export const invalidCursor = (tag: string) =>
  ["cursor-invalid", "cursor-expired", "snapshot-changed"].includes(tag);

export function createSkillsSources(
  read: () => SkillsView,
  auth: SkillsAuthority,
  changed: () => void,
  invalidate: (id?: SkillsSourceId, evicted?: boolean) => void,
) {
  const lanes = new Map<SkillsSourceId, Lane>();
  const proofs = new Map<
    string,
    {
      ref: ConnectSkillsActionRef;
      at: string;
      ids: Set<LibraryComponentId>;
      complete: boolean;
      overflowed: boolean;
      current: boolean;
    }
  >();
  let store: ConnectSkillsStore | undefined;
  let subscription: (() => void) | undefined;
  let observation: ConnectSkillsObservation | undefined;
  let shared: ReturnType<ConnectSkillsStore["getSnapshot"]> | undefined;
  let teams: readonly ConnectRegistryScope[] = [];
  let filter: LibraryPackageId | null = null;
  let pages = 0;
  const windowKey = () => (read().query.trim() ? "search" : read().tab);
  const windows = new Map<ReturnType<typeof windowKey>, { index: number; first: SkillsSourceId }>();
  const viewport = () => windows.get(windowKey());
  let next = 0;
  const space = (id: SkillsSourceId) => shared?.spaces.find((s) => s.ref.scope === id);
  const ready = (s: ConnectSkillsSpace | undefined) => s?.status === "ready" && !s.stale;
  const exact = (ref: ConnectSkillsScopeRef) => {
    const s = space(ref.scope);
    return lanes.has(ref.scope) && ready(s) && s?.ref === ref && s.role !== null ? s : null;
  };
  const drop = (id: SkillsSourceId, evicted = false) => {
    lanes.get(id)?.job?.abort();
    if (lanes.delete(id)) invalidate(id, evicted);
  };
  function add(l: Lane, rows: Row[]) {
    if (l.stale) {
      delete l.stale;
      l.rows = [];
      l.shifted = 0;
    }
    const offset = Math.max(0, WINDOW - l.rows.length);
    l.rows = l.rows.concat(rows.slice(0, offset));
    l.tail = rows.slice(offset);
  }
  function remote(l: Lane, s: ConnectSkillsSpace, chunk: ConnectSkillsChunk) {
    const rows: Row[] = [];
    const append = chunk.kind === "head-skills";
    if (!append) l.cursor = chunk.nextCursor;
    const entries = append
      ? chunk.revisions.map((head) => ({ packageId: chunk.packageId, head }))
      : chunk.packages;
    for (const { packageId, head } of entries) {
      if (!head) {
        const row = makeRow(
          { kind: "connect", actions: [], componentId: null },
          [s.ref.scope, packageId],
          packageId,
          null,
          ["package", s.ref.scope],
        );
        rows.push({ ...row, package: { source: s.ref, packageId } });
        continue;
      }
      const ref = { source: s.ref, packageId, revisionId: head.revisionId };
      const key = JSON.stringify([s.ref.scope, packageId, head.revisionId]);
      const prior = append ? proofs.get(key) : undefined;
      const proof = prior ?? {
        ref,
        at: head.publishedAt,
        ids: new Set<LibraryComponentId>(),
        complete: false,
        overflowed: append,
        current: true,
      };
      for (const { componentId } of head.skills ?? []) {
        if (proof.ids.has(componentId)) continue;
        if (proof.ids.size === 1024) proof.overflowed = true;
        else proof.ids.add(componentId);
      }
      proof.complete = head.summaryStatus === "ok" && head.skillsComplete === true;
      proofs.delete(key);
      proofs.set(key, proof);
      if (proofs.size > 8) proofs.delete(proofs.keys().next().value!);
      const cursor = append
        ? chunk.nextCursor
        : "skillsNextCursor" in head
          ? head.skillsNextCursor
          : null;
      if (cursor)
        l.heads.set(packageId, {
          kind: "head-skills",
          packageId,
          revisionId: head.revisionId,
          cursor,
        });
      else l.heads.delete(packageId);
      const chip = {
        ref,
        displayName: s.displayName,
        role: s.role,
        publisher: head.publisher ?? null,
        publishedAt: head.publishedAt,
        skillsComplete: head.skillsComplete === true,
        skillsNextCursor: cursor,
        summaryStatus: head.summaryStatus ?? ("unknown" as const),
      };
      const make = (
        componentId: LibraryComponentId | null,
        name: string,
        description?: string,
        badges?: string[],
      ) =>
        makeRow(
          { kind: "connect", actions: [ref], componentId },
          [packageId, head.revisionId, componentId],
          name,
          description,
          badges,
          [chip],
        );
      if (append)
        l.rows = l.rows.flatMap((row) => {
          if (
            row.view.chips[0]?.ref.revisionId !== head.revisionId ||
            row.view.chips[0].ref.packageId !== packageId
          )
            return [row];
          if (row.view.badges.includes("incomplete")) return [];
          return [
            { ...row, view: { ...row.view, chips: [{ ...chip, ref: row.view.chips[0].ref }] } },
          ];
        });
      if (head.skills?.length)
        rows.push(
          ...head.skills.map((skill) => make(skill.componentId, skill.name, skill.description)),
        );
      else if (!append || proof.ids.size === 0)
        rows.push(
          make(null, head.name ?? packageId, undefined, [
            head.summaryStatus !== "ok"
              ? (head.summaryStatus ?? "unknown")
              : cursor
                ? "incomplete"
                : "empty",
          ]),
        );
    }
    add(l, rows);
    l.state = l.heads.size ? "truncated" : "ready";
    l.progress = { mode: s.mode === "skills" ? "skills" : "packages", reason: null };
  }

  function sync() {
    if (!read().visible) return;
    const snapshot = store!.getSnapshot();
    const previous = shared;
    shared = snapshot;
    const accountChanged = previous && snapshot.account !== previous.account;
    const resetDemand = accountChanged && teams.length > 0;
    if (accountChanged) {
      teams = [];
      proofs.clear();
      invalidate(undefined, true);
      const jobs = [...lanes].filter(([id, l]) => (id === "local" || id === "inventory") && l.job);
      for (const [id] of jobs) start(id as "local" | "inventory");
    }
    const active = ["private", ...teams];
    for (const id of lanes.keys())
      if (id !== "inventory" && id !== "local" && !active.includes(id)) drop(id, true);
    for (const id of active as ConnectRegistryScope[]) {
      const before = previous?.spaces.find((s) => s.ref.scope === id);
      const s = space(id);
      if (
        before &&
        (before.ref !== s?.ref || (s?.status === "denied" && before.status !== "denied"))
      )
        invalidate(id, true);
      if (!lanes.has(id) || before?.ref !== s?.ref || before?.first !== s?.first) {
        drop(id);
        for (const [key, proof] of proofs)
          if (proof.ref.source.scope === id) {
            if (proof.ref.source !== s?.ref) proofs.delete(key);
            else proof.current = false;
          }
        const l = lane();
        lanes.set(id, l);
        if (s?.first) remote(l, s, s.first);
      } else if (!ready(s) || s?.role !== before?.role) {
        const l = lanes.get(id)!;
        l.job?.abort();
        delete l.job;
        if (ready(before)) invalidate(id);
      }
    }
    if (resetDemand) observation?.setDemand({ visible: true, scopes: ["private"] });
    changed();
    pump();
  }

  function target(): SkillInventoryTarget | null {
    return read().tab === "environment" ? { kind: "environment" } : read().launch.inventoryTarget;
  }
  function start(id: "local" | "inventory", refresh = false, keepRows = false) {
    const previous = keepRows ? lanes.get(id) : undefined;
    drop(id);
    const { launch, context } = read();
    const { authorization, config } = auth.value();
    const l = lane();
    lanes.set(id, l);
    const cap = authorization?.config;
    const rich =
      id === "inventory"
        ? cap?.environment.capabilities.skillInventory
        : cap?.librarySkillSummaries;
    const grant = authorization?.session;
    const command =
      id === "inventory" ? "listSkillInventory" : rich ? "listLibrarySkillSummaries" : "list";
    if (launch.inventoryTarget && auth.allows(command)) {
      if (previous?.rows.length) {
        l.rows = previous.rows;
        l.shifted = previous.shifted;
        l.stale = true;
      }
      l.progress = { ...previous?.progress, mode: rich ? "skills" : "packages", reason: null };
      void load(id, l, refresh);
    } else if (
      id === "inventory" &&
      !rich &&
      launch.inventoryTarget &&
      grant &&
      !grant.teamHost &&
      sessionGrantsScope(grant, AuthOrchestrationReadScope)
    ) {
      const resolved = target()!;
      const cwd = resolved.kind === "environment" ? null : launch.cwd;
      const held = localActivePromptCatalog(config?.providers ?? [], cwd);
      l.progress = { mode: "held", reason: "held" };
      l.state = held.instances.some(({ status }) => status === "pending" || status === "failed")
        ? "partial"
        : "ready";
      add(
        l,
        held.skills.flatMap(({ name, copies }) =>
          copies.map((copy) => {
            const ref = {
              kind: "inventory",
              environmentId: context.environmentId,
              target: resolved,
              snapshotId: "held",
              copyId: copy.id,
            } as const;
            const instanceId = activePromptCopyInstance(copy, launch.instanceId);
            const row = makeRow(ref, [name, copy.id], name, copy.description, ["held"]);
            return instanceId && isSkillName(name)
              ? { ...row, legacy: { copy, input: { instanceId, cwd, skillName: name } } }
              : row;
          }),
        ),
      );
    } else
      l.state =
        grant &&
        (grant.teamHost ||
          (launch.inventoryTarget && (id === "inventory" || rich || cap?.libraryManagement)))
          ? "denied"
          : "unavailable";
  }

  async function load(id: SkillsSourceId, l: Lane, refresh = false, head?: Head) {
    const controller = new AbortController();
    const signal = controller.signal;
    l.job = controller;
    const current = () => !signal.aborted && lanes.get(id) === l && l.job === controller;
    const environmentId = read().context.environmentId;
    const cursor = l.cursor;
    try {
      if (id === "inventory") {
        const resolved = target()!;
        const page = await auth.call(
          "listSkillInventory",
          {
            target: resolved,
            limit: 100,
            ...(cursor ? { cursor } : {}),
            ...(refresh ? { refresh } : {}),
          },
          signal,
        );
        if (!current()) return;
        if (l.stamp && l.stamp !== page.snapshotId) throw { reason: "snapshot-changed" };
        l.stamp = page.snapshotId;
        const { coverage, checkout, instances, instancesTruncated } = page;
        l.progress = {
          mode: "skills",
          reason: coverage,
          inventory: { coverage, checkout, instances, instancesTruncated },
        };
        l.state =
          l.state === "truncated" ||
          coverage === "partial-truncated" ||
          instancesTruncated ||
          page.rows.some((r) => r.aliasesTruncated || r.observationsTruncated)
            ? "truncated"
            : coverage === "held"
              ? "ready"
              : "partial";
        l.cursor = page.nextCursor;
        add(
          l,
          page.rows.map((inventory) => {
            const { copyId, name, description, provenance } = inventory;
            const ref = {
              kind: "inventory",
              environmentId,
              target: resolved,
              snapshotId: page.snapshotId,
              copyId,
            } as const;
            return { ...makeRow(ref, [copyId], name, description, [provenance]), inventory };
          }),
        );
      } else if (id === "local") {
        if (l.progress.mode === "packages") {
          const result = await auth.call("list", {}, signal);
          if (!current()) return;
          l.state = "ready";
          add(
            l,
            result.flatMap(({ revisions }) =>
              revisions
                .slice(0, 1)
                .filter((r) => !filter || r.packageId === filter)
                .map((r) =>
                  makeRow(
                    {
                      kind: "local",
                      environmentId,
                      packageId: r.packageId,
                      revisionId: r.revisionId,
                      componentId: null,
                    },
                    [r.packageId, r.revisionId],
                    r.name ?? r.packageId,
                    null,
                    ["package"],
                  ),
                ),
            ),
          );
        } else {
          const page = await auth.call(
            "listLibrarySkillSummaries",
            { limit: 100, ...(cursor ? { cursor } : {}), ...(filter ? { packageId: filter } : {}) },
            signal,
          );
          if (!current()) return;
          l.state =
            page.status === "ready"
              ? "ready"
              : page.status === "indexing"
                ? "partial"
                : "truncated";
          l.progress = { mode: "skills", reason: page.status };
          l.cursor = page.nextCursor;
          add(
            l,
            page.items.map((r) => {
              const componentId = r.kind === "skill" ? r.componentId : null;
              return makeRow(
                {
                  kind: "local",
                  environmentId,
                  packageId: r.packageId,
                  revisionId: r.revisionId,
                  componentId,
                },
                [r.packageId, r.revisionId, componentId, r.packageName],
                r.kind === "skill" ? r.skillName : (r.packageName ?? r.packageId),
                r.kind === "skill" ? r.description : null,
                r.kind === "skill" ? [] : [r.status],
              );
            }),
          );
        }
      } else {
        const s = space(id)!;
        const result = await store!.loadMore(s.ref, head ?? { kind: "packages", cursor: cursor! });
        if (!current() || !ready(space(id))) return;
        if (!result.ok) throw result;
        remote(l, s, result.value);
      }
    } catch (error) {
      if (!current()) return;
      const tag = failure(error);
      if (invalidCursor(tag) && (cursor || head)) {
        retry(id);
        return;
      }
      l.state = "error";
      l.progress = { ...l.progress, reason: tag };
    } finally {
      if (current()) {
        delete l.job;
        changed();
        pump();
      }
    }
  }

  const active = (id: SkillsSourceId) =>
    read().query.trim() ||
    (read().tab === "library"
      ? id === "local"
      : read().tab === "connect"
        ? id !== "inventory" && id !== "local"
        : id === "inventory");
  function request(id: SkillsSourceId, l: Lane, ref?: ConnectSkillsActionRef) {
    if (l.job || l.tail.length || (id !== "local" && id !== "inventory" && !ready(space(id))))
      return false;
    const head = ref ? l.heads.get(ref.packageId) : l.heads.values().next().value;
    if ((ref && head?.revisionId !== ref.revisionId) || (!head && !l.cursor)) return false;
    void load(id, l, false, head);
    return true;
  }
  function pump() {
    const all = [...lanes];
    if (
      !read().visible ||
      viewport() ||
      pages >= 4 ||
      all.some(([, l]) => l.job) ||
      all.reduce((n, [, l]) => n + l.rows.length, 0) >= WINDOW
    )
      return;
    for (let i = 0; i < all.length; i++) {
      const [id, l] = all[next++ % all.length]!;
      if (l.state !== "error" && request(id, l)) {
        pages++;
        changed();
        break;
      }
    }
  }
  function more(id: SkillsSourceId, ref?: ConnectSkillsActionRef) {
    const l = lanes.get(id);
    if (!l || !active(id)) return;
    const advance = () =>
      windows.set(windowKey(), {
        index: Math.max(viewport()?.index ?? 0, l.shifted) + 1,
        first: id,
      });
    if (overflowed.has(id)) {
      advance();
      changed();
      return;
    }
    if (!hasMore(l)) return;
    if (l.tail.length || l.rows.length === WINDOW) {
      advance();
      invalidate(id);
      l.job?.abort();
      delete l.job;
      const rest = l.tail;
      l.rows = [];
      l.shifted++;
      add(l, rest);
      if (l.rows.length) {
        changed();
        return;
      }
    }
    request(id, l, ref);
    changed();
  }
  function retry(id: SkillsSourceId) {
    if (!read().visible) return;
    if (id === "local" || id === "inventory") start(id, id === "inventory", true);
    else {
      const s = space(id);
      const l = lanes.get(id);
      if (s && l)
        void store!.retrySpace(s.ref).then((result) => {
          if (lanes.get(id) === l && !result.ok) {
            l.state = "error";
            l.progress = { ...l.progress, reason: result.error };
            changed();
          }
        });
    }
    changed();
  }
  function reset() {
    for (const id of lanes.keys()) drop(id);
    proofs.clear();
    pages = next = 0;
    windows.clear();
  }

  let cached: ReadonlyMap<string, Row> = new Map();
  const overflowed = new Set<SkillsSourceId>();
  const actionRow = (ref: ConnectSkillsActionRef) =>
    [...cached.values()].find((r) => r.view.chips.some((c) => c.ref === ref));
  const query = () => read().query.trim().toLowerCase();
  function rows() {
    overflowed.clear();
    const result = new Map<string, Row>();
    const q = query();
    const first = viewport()?.first;
    const ordered = [...lanes].sort(([a], [b]) => Number(b === first) - Number(a === first));
    for (const [id, l] of ordered)
      if (active(id))
        for (const row of l.rows) {
          if (q && !row.search.includes(q)) continue;
          const previous = result.get(row.view.id);
          if (!previous && result.size === WINDOW) {
            overflowed.add(id);
            continue;
          }
          if (previous && row.view.ref.kind === "connect") {
            const chips = [
              ...new Map(
                [...previous.view.chips, ...row.view.chips].map((c) => [c.ref.source.scope, c]),
              ).values(),
            ];
            const prior = cached.get(row.view.id);
            result.set(
              row.view.id,
              prior &&
                chips.length === prior.view.chips.length &&
                chips.every((c, i) => c === prior.view.chips[i])
                ? prior
                : {
                    ...row,
                    view: {
                      ...row.view,
                      chips,
                      ref: { ...row.view.ref, actions: chips.map((c) => c.ref) },
                    },
                  },
            );
          } else result.set(row.view.id, row);
        }
    cached = result;
    return [...result.values()].map((r) => r.view);
  }
  return {
    rows,
    exact,
    retry,
    more,
    reset,
    row: (ref: SkillsRowRef) =>
      ref.kind === "connect" || !lanes.get(ref.kind)?.stale
        ? [...cached.values()].find((r) => r.view.ref === ref)
        : undefined,
    actionRow,
    live: (ref: ConnectSkillsActionRef) => exact(ref.source) && Boolean(actionRow(ref)),
    rebound(row: SkillsRowView, scope?: ConnectRegistryScope) {
      const { ref } = row;
      if (ref.kind !== "connect" && lanes.get(ref.kind)?.stale) return undefined;
      if (ref.kind === "inventory")
        return lanes.get("inventory")?.rows.find((r) => r.view.id === row.id);
      if (ref.kind === "local")
        return lanes.get("local")?.rows.find((r) => reuseUnchanged(ref, r.view.ref) === ref);
      const scopes = scope ? [scope] : row.chips.map((chip) => chip.ref.source.scope);
      return (
        cached.get(row.id) ??
        scopes.flatMap((id) => lanes.get(id)?.rows ?? []).find((r) => r.view.id === row.id)
      );
    },
    settled(ids: readonly SkillsSourceId[]) {
      return (
        observation &&
        ids.every((id) => {
          const l = lanes.get(id);
          const status = space(id)?.status;
          return (
            l &&
            !l.job &&
            status !== "loading" &&
            status !== "idle" &&
            ((id !== "inventory" && id !== "local") || !auth.value().waiting)
          );
        })
      );
    },
    get store() {
      return store;
    },
    start(id?: "inventory" | "local") {
      if (id) start(id);
      else {
        start("inventory");
        start("local");
      }
      changed();
    },
    open(nextStore: ConnectSkillsStore) {
      store = nextStore;
      if (shared && shared.account !== store.getSnapshot().account) teams = [];
      const stop = (subscription = store.subscribe(sync));
      const observed = store.observeSkillSummaries({
        visible: true,
        scopes: ["private", ...teams],
      });
      if (stop !== subscription) {
        observed.dispose();
        return;
      }
      observation = observed;
      sync();
    },
    close(keep = false) {
      subscription?.();
      subscription = undefined;
      observation?.dispose();
      observation = undefined;
      if (!keep) {
        store = shared = undefined;
        teams = [];
      }
      reset();
    },
    setTeams(scopes: readonly ConnectRegistryScope[]) {
      teams = [...new Set(scopes.filter((s) => s !== "private"))].slice(-4);
      observation?.setDemand({ visible: true, scopes: ["private", ...teams] });
      if (read().visible) sync();
      else changed();
    },
    setFilter(id: LibraryPackageId | null, restart = true) {
      if (filter === id) return;
      filter = id;
      if (!restart) return;
      if (read().visible) {
        invalidate("local", true);
        start("local");
      }
      changed();
    },
    refresh() {
      pages = 0;
      windows.clear();
      start("inventory", true, true);
      start("local", false, true);
      if (shared?.account) void store?.refresh(shared.account);
      changed();
    },
    revalidate() {
      if (!read().visible || !store || !observation) return;
      const scopes = ["private", ...teams] as const;
      // WP4 checks age on a new visible demand. Keep the existing observer live across the check.
      const focus = store.observeSkillSummaries({ visible: false, scopes });
      try {
        focus.setDemand({ visible: true, scopes });
      } finally {
        focus.dispose();
      }
    },
    retryTeams() {
      if (shared?.account) void store?.retryTeams(shared.account);
    },
    back() {
      reset();
      start("inventory");
      start("local");
      shared = undefined;
      sync();
    },
    compare(
      ref: ConnectSkillsActionRef,
      id: LibraryComponentId,
    ): ReturnType<SkillsManagerAdapter["compareHead"]> {
      if (!exact(ref.source)) return "unknown";
      const relevant = [...proofs.values()].filter(
        (p) => p.ref.source === ref.source && p.ref.packageId === ref.packageId,
      );
      const before = relevant.find((p) => p.ref.revisionId === ref.revisionId);
      const after = relevant.find((p) => p.current);
      if (!after?.complete) return "unknown";
      if (after.ids.has(id)) return "present";
      return !after.overflowed &&
        before?.ids.has(id) &&
        (Date.parse(after.at) > Date.parse(before.at) ||
          (Date.parse(after.at) === Date.parse(before.at) && after.ref.revisionId < ref.revisionId))
        ? "removed"
        : "unknown";
    },
    snapshot() {
      const progress: Partial<Record<SkillsSourceId, SkillsSourceProgress>> = {};
      let window = viewport()?.index ?? 0;
      const sources = [...lanes].map(([id, l]) => {
        if (active(id)) window = Math.max(window, l.shifted);
        const s = space(id);
        progress[id] = s?.error ? { ...l.progress, reason: s.error } : l.progress;
        const status =
          id === "local" || id === "inventory"
            ? l.job
              ? "loading"
              : l.state
            : !s
              ? shared?.account && id === "private"
                ? "loading"
                : "unavailable"
              : s.status === "admission-refused"
                ? "unavailable"
                : s.status === "idle"
                  ? "loading"
                  : s.status === "ready"
                    ? l.job
                      ? "loading"
                      : l.state
                    : s.status;
        return {
          id,
          status,
          label: s?.displayName ?? id,
          hasMore: hasMore(l) || overflowed.has(id),
          stale: l.stale === true || s?.stale === true,
        } as const;
      });
      return {
        window,
        localPackageFilter: filter,
        teamScopes: teams,
        sources,
        sourceProgress: progress,
        teams: (shared?.spaces ?? []).map((s): SkillsManagerSnapshot["teams"][number] => {
          const { ref, displayName, role, status, stale } = s;
          const selected = ref.scope === "private" || teams.includes(ref.scope);
          const actionUnavailable = !selected
            ? "unselected"
            : stale
              ? "stale"
              : status === "denied"
                ? "denied"
                : !lanes.has(ref.scope) || !ready(s) || role === null
                  ? "unavailable"
                  : null;
          return { ref, displayName, role, status, stale, selected, actionUnavailable };
        }),
        teamsStatus: shared?.teamsStatus ?? ("idle" as const),
      };
    },
  };
}
export type SkillsSources = ReturnType<typeof createSkillsSources>;
