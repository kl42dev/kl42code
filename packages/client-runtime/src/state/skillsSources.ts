import {
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type SkillInventoryTarget,
} from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import { activePromptCopyInstance, localActivePromptCatalog } from "../providerSkills.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type {
  SkillsSourceId,
  SkillsRowRef,
  SkillsSourceProgress,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsOwner,
  SkillsView,
} from "./skillsManager.ts";
import type {
  ConnectSkillsActionRef,
  ConnectSkillsChunk,
  ConnectSkillsStore,
  ConnectSkillsSpace,
  ConnectSkillsScopeRef,
  ConnectSkillsObservation,
} from "./connectRegistry.ts";
import {
  createSkillsLaneRows,
  connectSpaceLabel,
  fileRecovery,
  hasMore,
  inventoryEvidence,
  isSkillName,
  lane,
  laneStatus,
  makeRow,
  WINDOW,
  type Head,
  type Lane,
  type Row,
} from "./skillsSourceRows.ts";
import {
  skillCapability,
  failure,
  type SkillsLocalPackageFilterEdit,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";

export const invalidCursor = (tag: string) =>
  ["cursor-invalid", "cursor-expired", "snapshot-changed"].includes(tag);

export function createSkillsSources(
  read: () => SkillsView,
  auth: SkillsAuthority,
  changed: () => void,
  invalidate: (id: SkillsOwner, evicted?: boolean) => void,
  connectConfigured: () => boolean = () => true,
  connectSessionLoading: () => boolean = () => false,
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
  const connectReason = () =>
    !shared?.account && connectSessionLoading()
      ? "connect-loading"
      : !connectConfigured()
        ? "no-public-config"
        : !shared?.account
          ? "signed-out"
          : null;
  const connectLaunchReason = (scope: ConnectRegistryScope) => {
    const reason = connectReason();
    if (reason === "signed-out" && !shared) return "connect-loading";
    if (reason) return reason;
    const s = space(scope);
    if (scope === "private") return s?.status === "denied" ? "denied" : null;
    if (shared?.teamsStatus === "loading") return "connect-loading";
    if (shared?.teamsStatus === "error") return "unavailable";
    if (s) return s.status === "denied" ? "denied" : null;
    if (shared?.teamsStatus === "ready") return "space-not-found";
    const personal = space("private");
    if (!personal || personal.status === "idle" || personal.status === "loading")
      return "connect-loading";
    return personal.status === "error" ? "unavailable" : "space-not-found";
  };
  const surfaceReason = () => (read().suspended ? "suspended" : !read().visible ? "hidden" : null);
  const scopeReason = (ref: ConnectSkillsScopeRef): SkillsUnavailable | null => {
    const s = space(ref.scope);
    return (
      connectReason() ??
      (ref.scope !== "private" && !teams.includes(ref.scope)
        ? "unselected"
        : s?.status === "denied"
          ? "denied"
          : s?.stale
            ? "stale"
            : exact(ref)
              ? null
              : "unavailable")
    );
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
          ["package"],
        );
        rows.push({
          ...row,
          package: {
            source: s.ref,
            packageId,
            spaceLabel: connectSpaceLabel(s.ref.scope, s.displayName),
          },
        });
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

  function evictConnect(scopes: readonly ConnectRegistryScope[]) {
    const ids = new Set<SkillsOwner>(["connect-account", "private", ...teams, ...scopes]);
    for (const id of lanes.keys()) if (id !== "inventory" && id !== "local") ids.add(id);
    teams = [];
    proofs.clear();
    for (const id of ids) {
      invalidate(id, true);
      if (id !== "connect-account") drop(id);
    }
  }

  function sync() {
    if (!read().visible) return;
    const snapshot = store!.getSnapshot();
    const previous = shared;
    shared = snapshot;
    const accountChanged = previous && snapshot.account !== previous.account;
    const resetDemand = accountChanged && teams.length > 0;
    if (accountChanged) evictConnect(previous.spaces.map(({ ref }) => ref.scope));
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
      } else {
        const l = lanes.get(id)!;
        if (!ready(s) || s?.role !== before?.role) {
          l.job?.abort();
          delete l.job;
        }
        const metadataChanged =
          s && (s.displayName !== before?.displayName || s.role !== before?.role);
        if (metadataChanged) {
          const { displayName, role } = s;
          const withMetadata = (row: Row): Row => {
            if (row.package)
              return {
                ...row,
                view: { ...row.view },
                package: { ...row.package, spaceLabel: connectSpaceLabel(id, displayName) },
              };
            const chip = row.view.chips[0];
            return chip
              ? { ...row, view: { ...row.view, chips: [{ ...chip, displayName, role }] } }
              : row;
          };
          l.rows = l.rows.map(withMetadata);
          l.tail = l.tail.map(withMetadata);
        }
        if (metadataChanged || ready(s) !== ready(before)) invalidate(id);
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
            const row = {
              ...makeRow(ref, [name, copy.id], name, copy.description, ["held"]),
              ...(isSkillName(name) && { pinKey: name }),
            };
            return instanceId && isSkillName(name)
              ? { ...row, legacy: { copy, input: { instanceId, cwd, skillName: name } } }
              : row;
          }),
        ),
      );
    } else
      l.state =
        auth.value().restricted ||
        (grant &&
          (grant.teamHost ||
            (launch.inventoryTarget && (id === "inventory" || rich || cap?.libraryManagement))))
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
        const ref = space(id)!.ref;
        const result = await store!.loadMore(ref, head ?? { kind: "packages", cursor: cursor! });
        const s = space(id);
        if (!current() || !s || !ready(s)) return;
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
    Boolean(read().query.trim()) ||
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
    if (!l || moreReason(id, ref)) return;
    if (ref) {
      request(id, l, ref);
      changed();
      return;
    }
    const advance = () =>
      windows.set(windowKey(), {
        index: Math.max(viewport()?.index ?? 0, l.shifted) + 1,
        first: id,
      });
    if (overflowed(id)) {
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
  function moreReason(id: SkillsSourceId, ref?: ConnectSkillsActionRef): SkillsUnavailable | null {
    const l = lanes.get(id);
    const reason =
      surfaceReason() ?? (!ref && !active(id) ? "inactive-lane" : !l ? "unavailable" : null);
    if (reason || !l) return reason ?? "unavailable";
    if (ref) {
      const scope = scopeReason(ref.source);
      if (scope) return scope;
      if (l.heads.get(ref.packageId)?.revisionId !== ref.revisionId) return "no-more";
      if (l.tail.length || overflowed(id)) return "window-full";
    } else {
      if (overflowed(id) || l.tail.length) return null;
      if (!hasMore(l)) return "no-more";
    }
    if (l.job) return "busy";
    if (l.stale || space(id)?.stale) return "stale";
    return id !== "inventory" && id !== "local" && !ready(space(id)) ? "unavailable" : null;
  }
  function retry(id: SkillsSourceId) {
    if (!read().visible) return;
    if (id === "local" || id === "inventory") start(id, id === "inventory", true);
    else {
      const s = space(id);
      const l = lanes.get(id);
      if (s && l && !connectReason())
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
  function setTeams(scopes: readonly ConnectRegistryScope[]) {
    teams = [...new Set(scopes.filter((s) => s !== "private"))].slice(-4);
    observation?.setDemand({ visible: true, scopes: ["private", ...teams] });
    if (read().visible) sync();
    else changed();
  }
  function detachConnect() {
    subscription?.();
    subscription = undefined;
    observation?.dispose();
    observation = undefined;
  }

  const laneRows = createSkillsLaneRows({
    lanes,
    read,
    exact,
    active,
    first: () => viewport()?.first,
  });
  const overflowed = laneRows.overflowed;
  const query = () => read().query.trim().toLowerCase();
  const rowReason = (ref: SkillsRowRef): SkillsUnavailable | null =>
    surfaceReason() ?? (ref.kind !== "connect" && lanes.get(ref.kind)?.stale ? "stale" : null);
  function localFilterReason(): SkillsUnavailable | null {
    const state = lanes.get("local")?.state;
    return (
      surfaceReason() ??
      (state === "denied"
        ? "denied"
        : !read().launch.inventoryTarget
          ? "needs-project"
          : state === "unavailable"
            ? "unsupported"
            : null)
    );
  }
  function localFilterEdit(): SkillsLocalPackageFilterEdit | null {
    if (
      filter === null &&
      !active("local") &&
      lanes.get("local")?.progress.reason !== "index-too-large"
    )
      return null;
    const apply = skillCapability(localFilterReason());
    return { applied: filter, apply, clear: filter === null ? null : apply };
  }
  return {
    ...laneRows,
    exact,
    space,
    spaceLabel: (scope: ConnectRegistryScope | null) =>
      connectSpaceLabel(scope, scope === null ? undefined : space(scope)?.displayName),
    connectReason,
    connectLaunchReason,
    connectAccount: () => shared?.account ?? null,
    scopeReason,
    moreReason,
    retry,
    more,
    reset,
    rowReason,
    localFilterReason,
    openRowReason(ref: SkillsRowRef, localRead?: boolean): SkillsUnavailable | null {
      return (
        rowReason(ref) ??
        (ref.kind === "local" && !(localRead ?? auth.allows("readRevision")) ? "denied" : null)
      );
    },
    retryTeamsReason: () => surfaceReason() ?? connectReason(),
    inventoryEvidence: () => inventoryEvidence(lanes.get("inventory")),
    fileRecovery: (ref: Extract<SkillsRowRef, { kind: "inventory" }>) =>
      fileRecovery(lanes.get("inventory"), auth, ref),
    emptyReason(
      sources: SkillsManagerSnapshot["sources"],
    ): NonNullable<SkillsManagerSnapshot["emptyReason"]> {
      const shown = sources.filter(({ id }) => active(id));
      if (shown.some(({ status }) => status === "loading")) return "loading";
      if (read().tab === "connect" && !query()) {
        const reason = connectReason();
        if (reason)
          return reason === "connect-loading"
            ? "loading"
            : reason === "signed-out"
              ? "signed-out"
              : "unavailable";
      }
      if (
        !shown.some(
          ({ status }) => status === "ready" || status === "partial" || status === "truncated",
        )
      )
        return "unavailable";
      return query() && [...lanes.values()].some((l) => l.rows.length)
        ? "no-match"
        : "nothing-here";
    },
    health(owners: readonly SkillsOwner[]) {
      let checking = false;
      for (const id of owners) {
        if (id === "connect-account") {
          if (connectReason()) return "stale";
          continue;
        }
        const l = lanes.get(id);
        const remote = id !== "inventory" && id !== "local";
        const s = remote ? space(id) : undefined;
        if (
          l?.job ||
          (!remote && auth.value().waiting) ||
          s?.status === "loading" ||
          s?.status === "idle" ||
          !l
        ) {
          checking = true;
        } else if (
          l.stale ||
          (remote
            ? !ready(s)
            : l.state === "error" || l.state === "denied" || l.state === "unavailable")
        ) {
          return "stale";
        }
      }
      return checking ? "checking" : "ready";
    },
    paging(owners: readonly SkillsOwner[]) {
      if (
        viewport() ||
        pages >= 4 ||
        [...lanes.values()].reduce((n, l) => n + l.rows.length, 0) >= WINDOW
      )
        return false;
      return owners.some((id) => {
        if (id === "connect-account") return false;
        const l = lanes.get(id);
        return l && (l.cursor || l.heads.size) && l.state !== "error";
      });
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
      detachConnect();
      if (!keep) {
        store = shared = undefined;
        teams = [];
      }
      reset();
    },
    disableConnect() {
      detachConnect();
      evictConnect(shared?.spaces.map(({ ref }) => ref.scope) ?? []);
      store = shared = undefined;
      changed();
    },
    setTeams,
    setTeamScope(scope: ConnectRegistryScope, selected: boolean) {
      if (scope === "private") return;
      const remaining = teams.filter((id) => id !== scope);
      setTeams(selected ? [...remaining, scope] : remaining);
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
        const status = laneStatus(id, l, s, Boolean(shared?.account));
        return {
          id,
          status,
          label: s?.displayName ?? id,
          hasMore: moreReason(id) === null,
          stale: l.stale === true || s?.stale === true,
          active: active(id),
          continuation: skillCapability(moreReason(id)),
          retry: skillCapability(
            surfaceReason() ??
              (l.job
                ? "busy"
                : id === "local" || id === "inventory"
                  ? status === "unavailable"
                    ? read().launch.inventoryTarget
                      ? "unavailable"
                      : "needs-project"
                    : status === "denied"
                      ? "denied"
                      : null
                  : (connectReason() ?? (s ? null : "unavailable"))),
          ),
        } as const;
      });
      return {
        window,
        localPackageFilter: filter,
        localPackageFilterEdit: localFilterEdit(),
        teamScopes: teams,
        sources,
        sourceProgress: progress,
        teams: (shared?.spaces ?? []).map((s): SkillsManagerSnapshot["teams"][number] => {
          const { ref, displayName, role, status, stale } = s;
          const selected = ref.scope === "private" || teams.includes(ref.scope);
          return {
            ref,
            displayName,
            role,
            status,
            stale,
            selected,
            select: skillCapability(
              surfaceReason() ??
                connectReason() ??
                (ref.scope === "private" ? "not-applicable" : null),
            ),
            tools: skillCapability(surfaceReason() ?? scopeReason(ref)),
            publish: skillCapability("needs-detail"),
          };
        }),
        teamsStatus: shared?.teamsStatus ?? ("idle" as const),
      };
    },
  };
}
export type SkillsSources = ReturnType<typeof createSkillsSources>;
