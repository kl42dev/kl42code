import { isWorkspaceOverlayRoute } from "../layout/workspace-overlay-routes";

export type NewTaskDraftRouteParams = {
  readonly requestId?: string;
  readonly environmentId?: string | string[];
  readonly projectId?: string | string[];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly title?: string | string[];
  readonly cloning?: string | string[];
  readonly draftId?: string | string[];
  readonly incomingShareId?: string | string[];
  readonly focusComposer?: boolean;
};

const MAX_CONSUMED_FOCUS_REQUESTS = 64;
const consumedComposerFocusRequests = new Set<string>();

export function consumeComposerFocusRequest(requestId: string | undefined): boolean {
  if (!requestId || consumedComposerFocusRequests.has(requestId)) return false;
  if (consumedComposerFocusRequests.size >= MAX_CONSUMED_FOCUS_REQUESTS) {
    const oldest = consumedComposerFocusRequests.values().next().value;
    if (oldest !== undefined) consumedComposerFocusRequests.delete(oldest);
  }
  consumedComposerFocusRequests.add(requestId);
  return true;
}

export function isDraftThreadRoute(
  route:
    | {
        readonly name: string;
        readonly params?: object;
      }
    | undefined,
) {
  return (
    route?.name === "Thread" && Boolean((route.params as { draft?: unknown } | undefined)?.draft)
  );
}

export function submittedThreadParams(environmentId: string, threadId: string) {
  return { draft: undefined, environmentId, threadId };
}

export function draftRouteIdentity(draft: NewTaskDraftRouteParams): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  return JSON.stringify([
    draft.requestId,
    first(draft.draftId),
    first(draft.environmentId),
    first(draft.projectId),
    draft.branch ?? null,
    draft.worktreePath ?? null,
    first(draft.incomingShareId),
  ]);
}

export interface NavigationRouteLike {
  readonly key: string;
  readonly name: string;
  readonly params?: object | undefined;
}

export interface NavigationStateLike {
  readonly index: number;
  readonly routes: ReadonlyArray<NavigationRouteLike>;
}

const PRESENTED_NON_THREAD_OVERLAYS: ReadonlySet<string> = new Set([
  "LinkedThread",
  "LinkedThreadFullscreen",
  "ThreadLocalPreview",
  "ThreadMcpApp",
]);

function routeThreadKeyOf(route: NavigationRouteLike): string | null {
  if (isDraftThreadRoute(route)) return null;
  const params = route.params as
    | {
        readonly environmentId?: string | readonly string[];
        readonly threadId?: string | readonly string[];
      }
    | undefined;
  if (!params) return null;
  const environmentId = Array.isArray(params.environmentId)
    ? params.environmentId[0]
    : params.environmentId;
  const threadId = Array.isArray(params.threadId) ? params.threadId[0] : params.threadId;
  if (typeof environmentId !== "string" || environmentId.trim().length === 0) return null;
  if (typeof threadId !== "string" || threadId.trim().length === 0) return null;
  return `${environmentId}:${threadId}`;
}

/**
 * Whether a mounted thread screen still owns the active thread in its stack.
 * Sheets, modals, and same-thread sub-routes or fullscreen views above it keep ownership;
 * pushing, replacing with, or fullscreening a different thread (or popping this route) ends it.
 */
export function isThreadRouteActiveInNavigationState(
  state: NavigationStateLike | undefined,
  current: { readonly routeKey: string; readonly threadKey: string | null },
): boolean {
  if (current.threadKey === null) return false;
  if (state === undefined) return true;
  const activeRoutes = state.routes.slice(0, state.index + 1);
  const myIndex = activeRoutes.findIndex((route) => route.key === current.routeKey);
  if (myIndex < 0) return false;
  for (let index = myIndex + 1; index < activeRoutes.length; index += 1) {
    const above = activeRoutes[index]!;
    if (above.name === "ThreadInspectorFullscreen") {
      if (routeThreadKeyOf(above) !== current.threadKey) return false;
      continue;
    }
    if (isWorkspaceOverlayRoute(above.name) || PRESENTED_NON_THREAD_OVERLAYS.has(above.name)) {
      continue;
    }
    if (above.name.startsWith("Thread") && routeThreadKeyOf(above) === current.threadKey) {
      continue;
    }
    return false;
  }
  return true;
}
