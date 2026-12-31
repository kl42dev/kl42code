import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  followOpenedThread,
  keptTeamId,
  resolveTeamScope,
  type FollowedThread,
} from "@t3tools/client-runtime/state/team-scope";
import { Atom } from "effect/reactivity";
import { useLayoutEffect } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell } from "../../state/entities";
import { teamScopesAtom } from "../../state/teamScope";
import { resolveActiveThreadRouteRef } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadOpenRequest } from "./routeReveal";

// Outlives the sidebar, whose drawer and Settings remounts must not follow the thread again.
const followedThreadAtom = Atom.make<FollowedThread | null>(null).pipe(Atom.keepAlive);

/** Saves the user's choice. The thread that is open now no longer changes it. */
export function chooseSidebarTeam(teamId: string | null): void {
  const followed = appAtomRegistry.get(followedThreadAtom);
  if (followed) appAtomRegistry.set(followedThreadAtom, { ...followed, done: true });
  useUiStateStore.getState().setSidebarTeamId(teamId);
}

/** The sidebar's team scope, which follows a thread opened outside it from the first render on. */
export function useSidebarTeamScope() {
  const scopes = useAtomValue(teamScopesAtom);
  const savedTeamId = useUiStateStore((store) => store.sidebarTeamId);
  const lastFollowed = useAtomValue(followedThreadAtom);
  const target = useShownThreadRouteTarget().shownTarget;
  const draft = useComposerDraftStore((store) =>
    target?.kind === "draft" ? store.getDraftSession(target.draftId) : null,
  );
  const redirect = useComposerDraftStore((store) =>
    target?.kind === "draft" ? store.getPromotedDraftRedirect(target.draftId) : null,
  );
  const threadRef = resolveActiveThreadRouteRef(target, draft, redirect);
  const request = useThreadOpenRequest(threadRef ? scopedThreadKey(threadRef) : null);
  const environmentId = threadRef?.environmentId ?? draft?.environmentId;
  const shell = useQuietThreadShell(threadRef);
  // The route is unknown for a moment on the way back from Settings, so no thread changes nothing.
  const { teamId, followed } =
    target !== null && environmentId !== undefined
      ? followOpenedThread({
          scopes,
          savedTeamId,
          opened: {
            key: target.kind === "draft" ? target.draftId : scopedThreadKey(target.threadRef),
            environmentId,
            exists: target.kind === "draft" || shell?.deletedAt === null,
            request,
          },
          followed: lastFollowed,
        })
      : { teamId: keptTeamId(scopes, savedTeamId), followed: lastFollowed };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits the scope this render already used before other controls read it; links and history open threads without a handler
  useLayoutEffect(() => {
    if (followed !== lastFollowed) appAtomRegistry.set(followedThreadAtom, followed);
    if (teamId !== savedTeamId) useUiStateStore.getState().setSidebarTeamId(teamId);
  }, [followed, lastFollowed, savedTeamId, teamId]);
  return { teams: scopes.teams, scope: resolveTeamScope(scopes, teamId) };
}
