import { assignNewThreadToFocus } from "@t3tools/client-runtime/state/sidebar-groups";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";

import { getMobileSidebarMode } from "../features/home/useChatMode";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";

interface NewThread {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
}

/**
 * Reads the focused group when the user creates threads, and returns how to record each thread
 * that action creates, so focus keeps showing it. A later focus change never moves it.
 */
export function captureNewThreadGroupFocus(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  preferences: {
    readonly preferencesAtom: typeof mobilePreferencesAtom;
    readonly savePreferences: typeof saveMobilePreferences;
  } = { preferencesAtom: mobilePreferencesAtom, savePreferences: saveMobilePreferences },
): (thread: NewThread) => Promise<void> {
  const current = registry.get(preferences.preferencesAtom);
  const focusedId =
    AsyncResult.isSuccess(current) &&
    current.value.sidebarGroupsEnabled &&
    getMobileSidebarMode() === "code"
      ? current.value.focusedSidebarGroup
      : null;
  return async (thread) => {
    if (focusedId == null) return;
    await runAtomCommand(registry, preferences.savePreferences, {
      transform: (latest) => {
        const state = {
          groups: latest.sidebarGroups ?? [],
          assignments: latest.sidebarGroupAssignments ?? {},
        };
        const next = assignNewThreadToFocus(
          state,
          latest.sidebarGroupsEnabled === true,
          focusedId,
          thread,
        );
        return next === state ? {} : { sidebarGroupAssignments: next.assignments };
      },
    });
  };
}
