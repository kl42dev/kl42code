import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  nextOlderSettledPages,
  olderSettledShelfView,
  sortOlderSettledScopes,
  unloadedProjectThreadCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";

import { appAtomRegistry } from "./atom-registry";
import { olderSettledThreads, threadFamilies } from "./threads";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const NO_OLDER_SETTLED: Atom.Atom<OlderSettled | null> = Atom.make(null);

/**
 * The Settled shelf for one scope when shells leave older settled threads out: which rows it may
 * list, how many threads it holds in all, and the pages read below each environment's cut, whose
 * rows merge into the thread list. `useOlderSettledShelfGrowth` reads the next pages.
 */
export function useOlderSettledShelf(input: {
  readonly scopes: ReadonlyArray<OlderSettledScope>;
  /** A collapsed shelf mounts no pages, so a reconnect reads none; expanding restores them. */
  readonly expanded: boolean;
  /** Rows the shelf shows; pages are read until it lists that many. */
  readonly visibleCount: number;
}) {
  const scopes = useMemo(() => sortOlderSettledScopes(input.scopes), [input.scopes]);
  const scopeKey = JSON.stringify(scopes);
  const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
  const pages = requested.scopeKey === scopeKey && input.expanded ? requested.pages : NO_PAGES;
  const shelfScopes = scopes.map((scope) => ({
    scope,
    pages: pages.get(scope.environmentId) ?? 0,
  }));
  const shelfKey = JSON.stringify(shelfScopes);
  const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts older settled thread pages into the shared thread registry while the shelf shows them
  useEffect(() => {
    const releases = (JSON.parse(shelfKey) as typeof shelfScopes).flatMap(({ scope, pages }) =>
      pages === 0
        ? []
        : [
            threadFamilies.mountRows(
              appAtomRegistry,
              scope.environmentId,
              olderSettledThreads.rowsKey(scope, pages),
              olderSettledThreads.pageRowsAtom(scope, pages),
            ),
          ],
    );
    return () => {
      for (const release of releases) release();
    };
  }, [shelfKey]);

  // The state setter stays out of the shared call, which the compiler would otherwise not cache.
  const view = olderSettledShelfView({
    scopes,
    environments: shelf,
    requested: pages,
    visibleCount: input.expanded ? input.visibleCount : 0,
    retryPages: (scope, count) => olderSettledThreads.retryPages(appAtomRegistry, scope, count),
  });
  const grow = (next: ReadonlyMap<EnvironmentId, number>) =>
    setRequested({ scopeKey, pages: next });
  return {
    ...view,
    grow,
    /** Reads the next global page now, for a shelf that does not grow on its own. */
    loadOlder: () => grow(nextOlderSettledPages({ requested: pages, environments: shelf })),
  };
}

/**
 * Reads the next pages while the shelf lists fewer rows than it shows. Null listed rows (a
 * focused group's shelf) never grow on their own; `loadOlder` reads on demand.
 */
export function useOlderSettledShelfGrowth(
  shelf: ReturnType<typeof useOlderSettledShelf>,
  listedSettledThreads: ReadonlyArray<EnvironmentThreadShell> | null,
) {
  const wanted =
    listedSettledThreads === null
      ? shelf.pages
      : wantedOlderSettledPages({
          requested: shelf.pages,
          environments: shelf.environments,
          listedCount: listedSettledThreads.length,
          visibleCount: shelf.visibleCount,
        });
  const { grow, pages } = shelf;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests more shelf pages when the loaded rows list fewer threads than the shelf shows
  useEffect(() => {
    if (wanted !== pages) grow(wanted);
  }, [wanted, pages, grow]);
}

/** Threads of these projects that this client does not hold, read once for a confirm. */
export function readUnloadedThreadCount(
  members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): number {
  return unloadedProjectThreadCount({
    olderSettled: (environmentId) =>
      appAtomRegistry.get(olderSettledThreads.olderSettledAtom(environmentId)),
    members,
    threads,
  });
}

/** How many older settled threads one project has, loaded or not, kept current for render. */
export function useOlderSettledCount(
  project: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null,
): number {
  const older = useAtomValue(
    project === null
      ? NO_OLDER_SETTLED
      : olderSettledThreads.olderSettledAtom(project.environmentId),
  );
  return project === null ? 0 : (older?.counts.get(project.id) ?? 0);
}
