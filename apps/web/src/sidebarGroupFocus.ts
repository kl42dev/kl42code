import { assignNewThreadToFocus } from "@t3tools/client-runtime/state/sidebar-groups";
import * as Schema from "effect/Schema";

import { getSidebarMode } from "./hooks/useChatMode";
import { readLocalStorageValue, writeLocalStorageValue } from "./hooks/useLocalStorage";
import { persistClientSettingsUpdate } from "./hooks/useSettings";

/** The focused sidebar group, per client: a group id or SIDEBAR_UNGROUPED_ID. */
export const FOCUSED_SIDEBAR_GROUP_KEY = "t3code:sidebar:focused-group";
export const FOCUSED_SIDEBAR_GROUP_SCHEMA = Schema.NullOr(Schema.String);

interface NewThread {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
}

/**
 * Reads the focused group when the user creates threads, and returns how to record each thread
 * that action creates, so focus keeps showing it. A later focus change never moves it. Await the
 * record before opening the thread: one that focus still hides ends the focus.
 */
export function captureNewThreadGroupFocus(): (thread: NewThread) => Promise<void> {
  const focusedId =
    getSidebarMode() === "chat"
      ? null
      : readLocalStorageValue(FOCUSED_SIDEBAR_GROUP_KEY, null, FOCUSED_SIDEBAR_GROUP_SCHEMA);
  return async (thread) => {
    if (focusedId === null) return;
    await persistClientSettingsUpdate((current) => {
      const state = {
        groups: current.sidebarGroups,
        assignments: current.sidebarGroupAssignments,
      };
      const next = assignNewThreadToFocus(state, current.sidebarGroupsEnabled, focusedId, thread);
      return next === state ? current : { ...current, sidebarGroupAssignments: next.assignments };
    }).catch((error: unknown) => {
      console.error("[SIDEBAR_GROUPS] could not keep a new thread in the focused group", error);
    });
  };
}

export function clearSidebarGroupFocus() {
  writeLocalStorageValue(FOCUSED_SIDEBAR_GROUP_KEY, null, null, FOCUSED_SIDEBAR_GROUP_SCHEMA);
}
