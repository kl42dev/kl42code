import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sidebarThreadInGroup,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { TeamScope } from "@t3tools/client-runtime/state/team-scope";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useLayoutEffect, useRef } from "react";

import { threadListV2RowIndex } from "../features/threads/threadListV2";
import { useSidebarRowThreadKey } from "../features/threads/useSidebarRowThreadKey";
import { appAtomRegistry } from "./atom-registry";

interface ThreadListRevealRequest {
  readonly threadKey: string;
}

/** A thread the visible thread list should scroll to; the list clears it once handled. */
export const threadListRevealRequestAtom = Atom.make<ThreadListRevealRequest | null>(null).pipe(
  Atom.keepAlive,
);

/**
 * The user asked to see this thread, keyed like `scopedThreadKey`, so the list shows and scrolls to
 * its row even when the thread is already open. Its own rows do not ask; they are in view.
 */
export function requestThreadListReveal(threadKey: string) {
  appAtomRegistry.set(threadListRevealRequestAtom, { threadKey });
}

/** A request from the other layout is old: a phone has no list beside the thread to answer it. */
export function useDropRevealOnLayoutChange(usesSplitView: boolean) {
  const previous = useRef(usesSplitView);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the window changes layout without a handler, before the lists of the new layout answer requests
  useLayoutEffect(() => {
    if (previous.current === usesSplitView) return;
    previous.current = usesSplitView;
    appAtomRegistry.set(threadListRevealRequestAtom, null);
  }, [usesSplitView]);
}

/** Drops the Code list's filters that hide a thread, and keeps the others. */
export function clearFiltersHiding(
  thread: EnvironmentThreadShell,
  list: {
    readonly selectedEnvironmentId: EnvironmentId | null;
    readonly selectedProjectRefs: ReadonlyArray<ScopedProjectRef> | null;
    readonly sidebarGroups: SidebarGroupsState | null;
    readonly focusedSidebarGroupId: string | null;
    readonly clearEnvironment: () => void;
    readonly clearProject: () => void;
    readonly exitFocus: () => void;
  },
) {
  const { selectedEnvironmentId, selectedProjectRefs, sidebarGroups, focusedSidebarGroupId } = list;
  if (selectedEnvironmentId !== null && selectedEnvironmentId !== thread.environmentId)
    list.clearEnvironment();
  if (
    selectedProjectRefs?.some(
      ({ environmentId, projectId }) =>
        environmentId === thread.environmentId && projectId === thread.projectId,
    ) === false
  )
    list.clearProject();
  if (
    sidebarGroups !== null &&
    focusedSidebarGroupId !== null &&
    !sidebarThreadInGroup(sidebarGroups, thread, focusedSidebarGroupId)
  )
    list.exitFocus();
}

/**
 * Scrolls the visible thread list to a requested thread. `onHidden` gets the key of a requested row
 * that the list lacks, and the list scrolls to the open thread once its row shows. A request waits
 * for `teamScope` to switch, so the filters of the scope it switches to are checked too. It scrolls
 * once: the route that it opened does not scroll again.
 */
export function useThreadListRevealTarget(
  items: ReadonlyArray<{ readonly key: string }>,
  scrollToIndex: (index: number) => void,
  enabled: boolean,
  activeRoute: { readonly routeKey: string; readonly rowKey: string } | undefined,
  teamScope: TeamScope,
  onHidden: (rowKey: string) => void,
) {
  const revealedRoute = useRef<string | null>(null);
  const scrolledRow = useRef<string | null>(null);
  const request = useAtomValue(threadListRevealRequestAtom);
  const requestedRowKey = useSidebarRowThreadKey(request?.threadKey ?? null);
  const requestedRow = requestedRowKey === null ? null : parseScopedThreadKey(requestedRowKey);
  const answers = requestedRow !== null && teamScope.includes(requestedRow.environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the list's imperative scroll when a reveal is requested from outside the list
  useEffect(() => {
    if (!enabled) return;
    // Replaced or dropped since this render.
    if (request !== null && appAtomRegistry.get(threadListRevealRequestAtom) !== request) return;
    if (activeRoute === undefined) revealedRoute.current = null;
    if (requestedRowKey !== null && answers) {
      appAtomRegistry.set(threadListRevealRequestAtom, null);
      const index = threadListV2RowIndex(items, requestedRowKey);
      if (index !== -1) {
        if (activeRoute?.rowKey === requestedRowKey) revealedRoute.current = activeRoute.routeKey;
        else scrolledRow.current = requestedRowKey;
        scrollToIndex(index);
        return;
      }
      revealedRoute.current = null;
      onHidden(requestedRowKey);
      return;
    }
    if (activeRoute === undefined || activeRoute.routeKey === revealedRoute.current) return;
    const index = threadListV2RowIndex(items, activeRoute.rowKey);
    if (index !== -1) {
      revealedRoute.current = activeRoute.routeKey;
      if (activeRoute.rowKey !== scrolledRow.current) scrollToIndex(index);
      scrolledRow.current = null;
    }
  }, [activeRoute, answers, enabled, items, onHidden, request, requestedRowKey, scrollToIndex]);
}
