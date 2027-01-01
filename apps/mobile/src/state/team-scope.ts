import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createTeamScopesAtom,
  followOpenedThread,
  keptTeamId,
  resolveTeamScope,
  type FollowedThread,
  type TeamScope,
} from "@t3tools/client-runtime/state/team-scope";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useLayoutEffect } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { draftRouteIdentity } from "../features/threads/thread-route-state";
import { appAtomRegistry } from "./atom-registry";
import { useQuietThreadShell } from "./entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { threadListRevealRequestAtom } from "./thread-list-reveal";
import { useComposerDraft } from "./use-composer-drafts";

const teamScopesAtom = createTeamScopesAtom(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);

// The choice made since launch, which applies before it is saved.
const chosenTeamAtom = Atom.make<{ readonly teamId: string | null } | null>(null).pipe(
  Atom.keepAlive,
);
const followedThreadAtom = Atom.make<FollowedThread | null>(null).pipe(Atom.keepAlive);

/** Null for Personal, undefined until the saved choice is read. */
const savedTeamIdAtom = Atom.make((get): string | null | undefined => {
  const chosen = get(chosenTeamAtom);
  if (chosen !== null) return chosen.teamId;
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? (preferences.value.sidebarTeamId ?? null) : undefined;
});

export const teamScopeAtom = Atom.make((get) =>
  resolveTeamScope(get(teamScopesAtom), get(savedTeamIdAtom)),
);

const settledAtom = Atom.map(teamScopeAtom, ({ settled }) => settled);

/** The environments the thread list covers now, for everything that offers projects or machines. */
export const useTeamScope = (): TeamScope => useAtomValue(teamScopeAtom);

export const readTeamScope = (): TeamScope => appAtomRegistry.get(teamScopeAtom);

/**
 * True while the scope is not settled, so a picker does not offer Personal's projects as the saved
 * team's. It ends after 10 seconds: without an answer from the relay the user chooses from them.
 */
export const lookingUpTeamAtom = Atom.make((get) => {
  if (get(settledAtom)) return false;
  const timer = setTimeout(() => get.setSelf(false), 10_000);
  get.addFinalizer(() => clearTimeout(timer));
  return true;
});

export const useScopeTeams = () => useAtomValue(teamScopesAtom, ({ teams }) => teams);

function saveTeam(teamId: string | null): void {
  appAtomRegistry.set(chosenTeamAtom, { teamId });
  void runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    { sidebarTeamId: teamId },
    { reportFailure: false },
  );
}

/** Saves the user's choice. The thread that is open now no longer changes it or the filters. */
export function chooseTeam(teamId: string | null): void {
  appAtomRegistry.set(threadListRevealRequestAtom, null);
  const followed = appAtomRegistry.get(followedThreadAtom);
  if (followed) appAtomRegistry.set(followedThreadAtom, { ...followed, done: true });
  saveTeam(teamId);
}

/**
 * Switches the scope when the open thread or draft lies outside it, once per opening and again when
 * the user asks to see the thread. A draft opened by its id alone names its project in its content.
 */
export function useFollowOpenedThread(params: ReactNavigation.RootParamList["Thread"] | undefined) {
  // Always mounted, so the wait counts from the launch and not from each picker.
  useAtomMount(lookingUpTeamAtom);
  const scopes = useAtomValue(teamScopesAtom);
  const savedTeamId = useAtomValue(savedTeamIdAtom);
  const lastFollowed = useAtomValue(followedThreadAtom);
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const draftProject = useComposerDraft(first(params?.draft?.draftId) ?? null).project;
  const reveal = useAtomValue(threadListRevealRequestAtom);
  const environmentId = params?.draft
    ? (first(params.draft.environmentId) ?? draftProject?.environmentId)
    : first(params?.environmentId);
  const threadId = first(params?.threadId);
  const key = params?.draft ? draftRouteIdentity(params.draft) : `${environmentId}:${threadId}`;
  const shell = useQuietThreadShell(
    !params?.draft && environmentId && threadId
      ? { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) }
      : null,
  );
  const request = reveal?.threadKey === key ? reveal : null;
  const next =
    savedTeamId === undefined
      ? null
      : environmentId
        ? followOpenedThread({
            scopes,
            savedTeamId,
            opened: {
              key,
              environmentId: EnvironmentId.make(environmentId),
              exists: params?.draft !== undefined || shell?.deletedAt === null,
              request,
            },
            followed: lastFollowed,
          })
        : { teamId: keptTeamId(scopes, savedTeamId), followed: null };
  const teamId = next?.teamId ?? null;
  const followed = next ? next.followed : lastFollowed;
  const switches = next !== null && teamId !== savedTeamId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links, notifications and history open threads without a handler that could switch the scope
  useLayoutEffect(() => {
    if (followed !== lastFollowed) appAtomRegistry.set(followedThreadAtom, followed);
    if (switches) saveTeam(teamId);
  }, [followed, lastFollowed, switches, teamId]);
}
