import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLink,
  type OrchestrationV2ThreadNote,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadReference,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadOutline, EnvironmentThreadShell } from "./models.ts";

export interface ThreadRosterTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** In the same environment as the thread whose roster this is. */
  readonly isLocal: boolean;
}

export interface ThreadRosterLink {
  readonly id: OrchestrationV2ThreadLink["id"];
  readonly kind: OrchestrationV2ThreadLink["kind"];
  readonly target: ThreadRosterTarget;
  /** The live title, else the one recorded with the link. Null when neither is known. */
  readonly title: string | null;
  /** Null when this client does not see the thread, such as one in an environment it cannot reach. */
  readonly status: string | null;
  readonly active: boolean;
  readonly note: string | null;
}

/** A thread this one runs without a task of its own: a captain took it over while it was idle. */
export interface ThreadRosterRunThread {
  readonly target: ThreadRosterTarget;
  readonly title: string;
  readonly status: string;
  readonly active: boolean;
}

export interface ThreadRosterOrigin {
  readonly target: ThreadRosterTarget;
  readonly title: string | null;
}

export interface ThreadRoster {
  /** Every subagent of the thread, one per child thread, oldest first. */
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  /** Only a captain has these. */
  readonly runThreads?: ReadonlyArray<ThreadRosterRunThread>;
  readonly links: ReadonlyArray<ThreadRosterLink>;
  readonly hiddenLinks: ReadonlyArray<ThreadRosterLink>;
  readonly launchedFrom: ThreadRosterOrigin | null;
  readonly note: OrchestrationV2ThreadNote | null;
  readonly activeSubagentCount: number;
  readonly activeLinkCount: number;
}

type RosterShell = Pick<EnvironmentThreadShell, "title" | "source">;
type RosterChild = RosterShell & Pick<EnvironmentThreadShell, "environmentId" | "id">;
type RosterProjection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "subagents" | "threadLinks"
> & {
  readonly thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "id" | "launchedFrom" | "note" | "captain"
  >;
};

const ACTIVE_THREAD_STATUSES: ReadonlySet<string | null> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function shellStatus(shell: RosterShell): string {
  return shell.source.activityRunStatus ?? shell.source.status;
}

/** A thread status as the agent status that rows know how to label and colour. */
export function threadSubagentStatus(status: string): OrchestrationV2Subagent["status"] {
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
      return "pending";
    case "running":
    case "waiting":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "interrupted";
    default:
      return "idle";
  }
}

/** Follow-ups sent to one child thread, here or on a linked environment, are one agent. */
function subagentThreadRef(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
  environmentId: EnvironmentId,
): ScopedThreadRef | null {
  if (subagent.childThreadId !== null) return { environmentId, threadId: subagent.childThreadId };
  const remote = subagent.remoteChild;
  return remote === undefined
    ? null
    : { environmentId: remote.environmentId, threadId: remote.threadId };
}

function workRank(status: OrchestrationV2Subagent["status"]): number {
  if (!isOrchestrationV2WorkActive(status)) return 0;
  return status === "pending" ? 1 : 2;
}

function orderMillis(subagent: OrchestrationV2Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

/** Of two tasks sent to one thread, the one that shows that thread's state: working, then newest. */
function isPreferredSubagent(
  candidate: OrchestrationV2Subagent,
  current: OrchestrationV2Subagent,
): boolean {
  return (
    (workRank(candidate.status) - workRank(current.status) ||
      orderMillis(candidate) - orderMillis(current) ||
      DateTime.toEpochMillis(candidate.updatedAt) - DateTime.toEpochMillis(current.updatedAt)) >= 0
  );
}

function selectSubagentsByThread(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  environmentId: EnvironmentId,
): ReadonlyArray<OrchestrationV2Subagent> {
  const byKey = new Map<string, OrchestrationV2Subagent>();
  for (const subagent of subagents) {
    const ref = subagentThreadRef(subagent, environmentId);
    const key = ref === null ? `task:${subagent.id}` : threadKey(ref);
    const current = byKey.get(key);
    if (current === undefined || isPreferredSubagent(subagent, current)) byKey.set(key, subagent);
  }
  return [...byKey.values()];
}

/** A finished task whose thread runs again, such as after a user's follow-up, shows that run. */
function withLiveThreadState(
  subagent: OrchestrationV2Subagent,
  shell: RosterShell | null,
): OrchestrationV2Subagent {
  if (
    shell === null ||
    subagent.workflow !== undefined ||
    isOrchestrationV2WorkActive(subagent.status)
  ) {
    return subagent;
  }
  const { source } = shell;
  const active = ACTIVE_THREAD_STATUSES.has(shellStatus(shell));
  const requestedAt = source.latestRunRequestedAt;
  const newerRun =
    requestedAt != null &&
    DateTime.toEpochMillis(requestedAt) >
      DateTime.toEpochMillis(subagent.completedAt ?? subagent.startedAt ?? subagent.updatedAt);
  if (!active && !newerRun) return subagent;
  const { progress: _progress, ...rest } = subagent;
  return {
    ...rest,
    status: threadSubagentStatus(shellStatus(shell)),
    startedAt: (active ? source.activityRunStartedAt : source.latestRunStartedAt) ?? null,
    completedAt: active ? null : (source.latestRunCompletedAt ?? null),
    result: null,
  };
}

/**
 * Everyone a thread works with: its subagents, the threads it launched or was linked to, and the
 * thread that launched it. A linked thread that is also a subagent is listed once, as the subagent.
 */
export function deriveThreadRoster(input: {
  readonly environmentId: EnvironmentId;
  readonly projection: RosterProjection;
  readonly shellOf: (ref: ScopedThreadRef) => RosterShell | null;
  /** The threads whose lineage names this one as their parent. */
  readonly children?: ReadonlyArray<RosterChild>;
  /** Whether a filter keeps the thread out of every list, so its title must not show here either. */
  readonly isFiltered?: (ref: ScopedThreadRef, shell: RosterShell | null) => boolean;
}): ThreadRoster {
  const { environmentId, projection, shellOf } = input;
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const subagents = selectSubagentsByThread(
    projection.subagents.filter(({ runId }) => runId === null || !rolledBackRunIds.has(runId)),
    environmentId,
  )
    .map((subagent) => {
      const ref = subagentThreadRef(subagent, environmentId);
      return ref === null ? subagent : withLiveThreadState(subagent, shellOf(ref));
    })
    .sort(
      (left, right) =>
        orderMillis(left) - orderMillis(right) ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  const subagentKeys = new Set(
    subagents.flatMap((subagent) => {
      const ref = subagentThreadRef(subagent, environmentId);
      return ref === null ? [] : [threadKey(ref)];
    }),
  );

  /** Null when the thread is filtered out of every list. */
  const resolve = (targetEnvironmentId: EnvironmentId | null | undefined, threadId: ThreadId) => {
    const ref = { environmentId: targetEnvironmentId ?? environmentId, threadId };
    const shell = shellOf(ref);
    if (input.isFiltered?.(ref, shell) === true) return null;
    return { shell, target: { ...ref, isLocal: ref.environmentId === environmentId } };
  };

  const runThreads =
    projection.thread.captain == null
      ? []
      : (input.children ?? []).flatMap((child): ReadonlyArray<ThreadRosterRunThread> => {
          const resolved = resolve(child.environmentId, child.id);
          if (resolved === null || subagentKeys.has(threadKey(resolved.target))) return [];
          const status = shellStatus(child);
          return [
            {
              target: resolved.target,
              title: child.title,
              status,
              active: ACTIVE_THREAD_STATUSES.has(status),
            },
          ];
        });
  const listedKeys = new Set([
    ...subagentKeys,
    ...runThreads.map(({ target }) => threadKey(target)),
  ]);

  const links: ThreadRosterLink[] = [];
  const hiddenLinks: ThreadRosterLink[] = [];
  for (const link of projection.threadLinks ?? []) {
    const resolved = resolve(link.targetEnvironmentId, link.targetThreadId);
    if (resolved === null || listedKeys.has(threadKey(resolved.target))) continue;
    const status = resolved.shell === null ? null : shellStatus(resolved.shell);
    (link.hiddenAt === null ? links : hiddenLinks).push({
      id: link.id,
      kind: link.kind,
      target: resolved.target,
      title: resolved.shell?.title ?? link.targetTitle,
      status,
      active: ACTIVE_THREAD_STATUSES.has(status),
      note: link.note ?? null,
    });
  }

  return {
    subagents,
    ...(runThreads.length === 0 ? {} : { runThreads }),
    links,
    hiddenLinks,
    launchedFrom: resolveThreadRosterOrigin(projection.thread.launchedFrom, resolve),
    note: projection.thread.note ?? null,
    activeSubagentCount:
      subagents.filter(({ status }) => isOrchestrationV2WorkActive(status)).length +
      runThreads.filter(({ active }) => active).length,
    activeLinkCount: links.filter(({ active }) => active).length,
  };
}

function resolveThreadRosterOrigin(
  launchedFrom: OrchestrationV2ThreadReference | undefined,
  resolve: (
    environmentId: EnvironmentId | undefined,
    threadId: ThreadId,
  ) => { readonly shell: RosterShell | null; readonly target: ThreadRosterTarget } | null,
): ThreadRosterOrigin | null {
  if (launchedFrom === undefined) return null;
  const resolved = resolve(launchedFrom.environmentId, launchedFrom.threadId);
  return resolved === null
    ? null
    : { target: resolved.target, title: resolved.shell?.title ?? launchedFrom.title ?? null };
}

/** Whether a client may change links and the note: `unsupported` on servers without them. */
export type ThreadRosterAccess = "editable" | "read-only" | "unsupported";

function resolveThreadRosterAccess(input: {
  readonly capabilities: ServerConfig["environment"]["capabilities"] | undefined;
  readonly permitted: boolean;
}): ThreadRosterAccess {
  if (input.capabilities?.threadLinksV1 !== true) return "unsupported";
  return input.permitted ? "editable" : "read-only";
}

const THREAD_LINK_CANDIDATES_MAX = 50;

/** Threads a user can link to this one: live ones here and in linked environments, newest first. */
export function selectThreadLinkCandidates(input: {
  readonly ref: ScopedThreadRef;
  /** Null until it loads. Nothing is offered then, as the listed threads are not known. */
  readonly roster: ThreadRoster | null;
  /** The shells every list may show, so filtered threads stay out of the picker. */
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly linkedEnvironmentIds: { readonly has: (environmentId: EnvironmentId) => boolean };
  readonly matches: (thread: EnvironmentThreadShell) => boolean;
}): ReadonlyArray<EnvironmentThreadShell> {
  const { ref, roster } = input;
  if (roster === null) return [];
  const listed = new Set([
    threadKey(ref),
    ...roster.subagents.flatMap((subagent) => {
      const child = subagentThreadRef(subagent, ref.environmentId);
      return child === null ? [] : [threadKey(child)];
    }),
    ...[...roster.links, ...roster.hiddenLinks, ...(roster.runThreads ?? [])].map(({ target }) =>
      threadKey(target),
    ),
  ]);
  return input.shells
    .filter(
      (thread) =>
        (thread.environmentId === ref.environmentId ||
          input.linkedEnvironmentIds.has(thread.environmentId)) &&
        thread.archivedAt === null &&
        thread.lineage.relationshipToParent !== "subagent" &&
        !listed.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })) &&
        input.matches(thread),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, THREAD_LINK_CANDIDATES_MAX);
}

function sameFields<Row extends object>(left: Row, right: Row): boolean {
  const keys = Object.keys(left) as Array<keyof Row>;
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

function sameTarget(left: ThreadRosterTarget, right: ThreadRosterTarget): boolean {
  return left.threadId === right.threadId && left.environmentId === right.environmentId;
}

/** Keeps the rows that did not change, so a list renders only the ones that did. */
function reuseRows<Row extends object>(
  previous: ReadonlyArray<Row>,
  next: ReadonlyArray<Row>,
  keyOf: (row: Row) => string,
  same: (left: Row, right: Row) => boolean,
): ReadonlyArray<Row> {
  const byKey = new Map(previous.map((row) => [keyOf(row), row]));
  const rows = next.map((row) => {
    const before = byKey.get(keyOf(row));
    return before !== undefined && same(before, row) ? before : row;
  });
  return arrayElementsEqual(previous, rows) ? previous : rows;
}

const sameRunThread = (left: ThreadRosterRunThread, right: ThreadRosterRunThread) =>
  sameTarget(left.target, right.target) && sameFields({ ...left, target: right.target }, right);

const sameLink = (left: ThreadRosterLink, right: ThreadRosterLink) =>
  sameTarget(left.target, right.target) && sameFields({ ...left, target: right.target }, right);

function reuseRoster(previous: ThreadRoster | null, next: ThreadRoster): ThreadRoster {
  if (previous === null) return next;
  const linkId = (link: ThreadRosterLink) => link.id;
  const sameOrigin =
    previous.launchedFrom !== null &&
    next.launchedFrom !== null &&
    previous.launchedFrom.title === next.launchedFrom.title &&
    sameTarget(previous.launchedFrom.target, next.launchedFrom.target);
  const roster: ThreadRoster = {
    ...next,
    subagents: reuseRows(previous.subagents, next.subagents, ({ id }) => id, sameFields),
    ...(next.runThreads === undefined
      ? {}
      : {
          runThreads: reuseRows(
            previous.runThreads ?? [],
            next.runThreads,
            ({ target }) => threadKey(target),
            sameRunThread,
          ),
        }),
    links: reuseRows(previous.links, next.links, linkId, sameLink),
    hiddenLinks: reuseRows(previous.hiddenLinks, next.hiddenLinks, linkId, sameLink),
    launchedFrom: sameOrigin ? previous.launchedFrom : next.launchedFrom,
  };
  return sameFields(previous, roster) ? previous : roster;
}

export function createThreadRosterAtoms(input: {
  readonly threadOutlineAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadOutline | null>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  /** Without it a captain's roster leaves out the idle threads it took over. */
  readonly lineageChildrenAtom?: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  readonly anyEnvironmentHidingAtom: Atom.Atom<boolean>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly configValueAtom: (environmentId: EnvironmentId | null) => Atom.Atom<ServerConfig | null>;
  /** Whether this client's session may change a thread's links and note. */
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
}) {
  const rosterAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ThreadRoster | null = null;
    return Atom.make((get) => {
      const outline = get(input.threadOutlineAtom(ref));
      if (outline === null) {
        previous = null;
        return previous;
      }
      const filteredKeys = get(input.hiddenThreadKeysAtom);
      const filtering = get(input.anyEnvironmentHidingAtom);
      const known = filtering
        ? new Set(enabledEnvironmentIds(get(input.catalogValueAtom)))
        : undefined;
      previous = reuseRoster(
        previous,
        deriveThreadRoster({
          environmentId: ref.environmentId,
          projection: outline.projection,
          shellOf: (target) => get(input.quietThreadShellAtom(target)),
          ...(outline.projection.thread.captain == null || input.lineageChildrenAtom === undefined
            ? {}
            : { children: get(input.lineageChildrenAtom(ref)) }),
          isFiltered: (target, shell) =>
            filteredKeys.has(threadKey(target)) ||
            // An unloaded thread's tags are unknown, so while filtering it may be one to leave out.
            (shell === null && known?.has(target.environmentId) === true),
        }),
      );
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-roster:${key}`));
  });
  const activeCountAtomFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const roster = get(rosterAtomFamily(key));
      return roster === null ? 0 : roster.activeSubagentCount + roster.activeLinkCount;
    }).pipe(Atom.withLabel(`environment-thread-roster-active-count:${key}`)),
  );
  const accessAtomFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ThreadRosterAccess => {
      const capabilities = get(input.configValueAtom(environmentId))?.environment.capabilities;
      return resolveThreadRosterAccess({
        capabilities,
        permitted: get(
          input.permissionAtom(capabilities?.threadLinksV1 === true ? environmentId : null),
        ),
      });
    }).pipe(Atom.withLabel(`environment-thread-roster-access:${environmentId}`)),
  );
  return {
    rosterAtom: (ref: ScopedThreadRef) => rosterAtomFamily(threadKey(ref)),
    /** Working subagents and linked threads across the whole thread, not one turn. */
    activeCountAtom: (ref: ScopedThreadRef) => activeCountAtomFamily(threadKey(ref)),
    accessAtom: (environmentId: EnvironmentId) => accessAtomFamily(environmentId),
  };
}
