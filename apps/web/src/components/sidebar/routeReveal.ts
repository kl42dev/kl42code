import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useRef } from "react";
import { create } from "zustand";

import { observeResize } from "~/lib/observeResize";

import { filterSidebarV2VisibleThreads } from "../Sidebar.logic";

// AppSidebarLayout owns this so drawer and Settings remounts preserve the chosen filters.
// Leaving Settings commits the router's location before its matches, briefly hiding thread params.
// Ignore null identities so the same thread does not look new during that gap. A draft has an
// identity but no key, so returning from one is a navigation.
export interface SidebarRouteReveal {
  observedKey: string | null;
  pendingKey: string | null;
  // A draft's first send names its thread without navigating; the user is not looking for it.
  pendingInPlace?: boolean;
  // The route whose thread the filters already show, or the user filtered since opening it.
  // A navigation widens filters until then and never after, whether or not its row mounted.
  shownKey?: string | null;
  // The last request to open the thread that this reveal has answered.
  openRequest?: object | null;
}

interface ThreadOpenRequest {
  readonly threadKey: string;
}

const useThreadOpenRequestStore = create<{ readonly request: ThreadOpenRequest | null }>()(() => ({
  request: null,
}));

/**
 * The user asked to open this thread, so the sidebar shows its row even when it is already open.
 * The route cannot tell: it stays the same, and returning from Settings navigates to it too.
 */
export function requestThreadReveal(ref: ScopedThreadRef): void {
  useThreadOpenRequestStore.setState({ request: { threadKey: scopedThreadKey(ref) } });
}

/** The latest request, once the route shows the thread it asks for. */
export function useThreadOpenRequest(routeThreadKey: string | null): object | null {
  return useThreadOpenRequestStore(({ request }) =>
    request?.threadKey === routeThreadKey ? request : null,
  );
}

export function pendingSidebarRouteReveal(
  reveal: SidebarRouteReveal,
  routeKey: string | null,
  inPlace = false,
  routeIdentity = routeKey,
  openRequest: object | null = null,
): string | null {
  if (routeIdentity === null) return null;
  const requested = openRequest !== null && reveal.openRequest !== openRequest;
  if (requested) reveal.openRequest = openRequest;
  if (requested || reveal.observedKey !== routeIdentity) {
    reveal.observedKey = routeIdentity;
    reveal.pendingKey = routeKey;
    reveal.pendingInPlace = inPlace && !requested;
    reveal.shownKey = null;
  }
  return reveal.pendingKey;
}

/** The user picked filters, so the open thread no longer widens them. */
export function keepSidebarFilters(reveal: SidebarRouteReveal, routeKey: string | null): void {
  reveal.shownKey = routeKey;
}

export function completeSidebarRouteReveal(reveal: SidebarRouteReveal): void {
  reveal.pendingKey = null;
}

// Each route change and each mount scroll to the open thread once. Render records
// the route, so a thread left before its row mounted still counts as a change.
// The row can mount after the route, once its shells arrive, so its ref scrolls.
export function useActiveRowReveal(reveal: SidebarRouteReveal, openRequest: object | null) {
  const mountRevealOwed = useRef(true);
  // Returns a ref cleanup while it waits on a hidden row, so an unmount releases the wait.
  const revealRow = (row: HTMLElement | null, rowKey: string): (() => void) | undefined => {
    if (row === null) return undefined;
    // Reading the request gives a mounted row a new ref when its thread is opened again.
    const revealOwed =
      reveal.pendingKey === rowKey && (openRequest === null || openRequest === reveal.openRequest);
    if (!revealOwed && !mountRevealOwed.current) return undefined;
    // The closed narrow sheet keeps rows mounted but hidden, and opening it does not
    // re-render them, so wait for the row to get a box before spending the reveal.
    if (row.getClientRects().length === 0) {
      const stopWaiting = observeResize(row, () => {
        if (row.getClientRects().length === 0) return;
        stopWaiting();
        revealRow(row, rowKey);
      });
      return stopWaiting;
    }
    const revealInPlace = reveal.pendingKey === rowKey && reveal.pendingInPlace === true;
    completeSidebarRouteReveal(reveal);
    mountRevealOwed.current = false;
    // A row under the pointer was just clicked, so it is in view; scrolling it would force a
    // layout mid-commit. Keyboard activation can come from a focused row scrolled out of view.
    if (revealInPlace || row.matches(":hover")) return undefined;
    row.scrollIntoView({ block: "nearest" });
    return undefined;
  };
  return revealRow;
}

type RevealableThread = Parameters<typeof filterSidebarV2VisibleThreads>[0][number];

// Render records the route before deciding, so the first render of a new route
// already widens the filters. Only a route reveal widens: the once-per-mount
// scroll never changes filters the user chose.
export function resolveSidebarRouteReveal<T extends RevealableThread>(input: {
  readonly reveal: SidebarRouteReveal;
  readonly routeKey: string | null;
  readonly routeIdentity?: string | null;
  readonly routeKeyInPlace: boolean;
  readonly openRequest?: object | null;
  readonly isSearching: boolean;
  /** The project scope as it reads on an environment. */
  readonly scopedProjectKeysOn: (environmentId: EnvironmentId | null) => ReadonlySet<string> | null;
  readonly selectedEnvironmentId: EnvironmentId | null;
  /** A saved environment that may still turn up and hide the thread. */
  readonly savedEnvironmentMissing: boolean;
  /** Whether the focused group holds a thread; null without a focused group. */
  readonly inFocus: ((thread: T) => boolean) | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly findThread: (key: string) => T | undefined;
}): {
  readonly pendingKey: string | null;
  readonly widensScope: boolean;
  readonly widensEnvironment: boolean;
  readonly endsFocus: boolean;
} {
  const { reveal, routeKey, isSearching, selectedEnvironmentId, delegatedUnderParent, findThread } =
    input;
  const pendingKey = pendingSidebarRouteReveal(
    reveal,
    routeKey,
    input.routeKeyInPlace,
    input.routeIdentity,
    input.openRequest,
  );
  // Search results replace the thread list; the reveal waits for it to return.
  const thread =
    routeKey === null || reveal.shownKey === routeKey || isSearching
      ? undefined
      : findThread(routeKey);
  const revealable =
    thread !== undefined &&
    filterSidebarV2VisibleThreads([thread], null, delegatedUnderParent).length === 1;
  const widensEnvironment =
    revealable && selectedEnvironmentId !== null && thread.environmentId !== selectedEnvironmentId;
  const scopedProjectKeys = input.scopedProjectKeysOn(
    widensEnvironment ? null : selectedEnvironmentId,
  );
  const widensScope =
    revealable &&
    filterSidebarV2VisibleThreads([thread], scopedProjectKeys, delegatedUnderParent).length === 0;
  // A thread just sent from a draft joins the focused group once the server confirms it.
  const endsFocus =
    revealable && reveal.pendingInPlace !== true && input.inFocus?.(thread) === false;
  // Only once the filters show it, so a render repeated before the write-back still widens.
  if (
    revealable &&
    !widensScope &&
    !widensEnvironment &&
    !endsFocus &&
    !input.savedEnvironmentMissing
  ) {
    reveal.shownKey = routeKey;
  }
  return { pendingKey, widensScope, widensEnvironment, endsFocus };
}
