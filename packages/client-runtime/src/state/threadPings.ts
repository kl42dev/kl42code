import {
  type ThreadId,
  type ThreadPing,
  type ThreadPingsEvent,
  type ThreadWakePause,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** An environment's open pings and paused threads. Closed pings are read per thread, on demand. */
export interface ThreadPingsState {
  readonly pings: ReadonlyArray<ThreadPing>;
  readonly wakePauses: ReadonlyArray<ThreadWakePause>;
}

export const EMPTY_THREAD_PINGS: ThreadPingsState = { pings: [], wakePauses: [] };

export function applyThreadPingsEvent(
  state: ThreadPingsState,
  event: ThreadPingsEvent,
): ThreadPingsState {
  switch (event.type) {
    case "snapshot":
      return { pings: event.pings, wakePauses: event.wakePauses };
    case "upserted": {
      const others = state.pings.filter((ping) => ping.id !== event.ping.id);
      // A ping that was closed leaves the list; its thread's Closed list reads it again.
      return { ...state, pings: event.ping.status === "open" ? [...others, event.ping] : others };
    }
    case "removed":
      return { ...state, pings: state.pings.filter((ping) => ping.id !== event.pingId) };
    case "wakes": {
      const others = state.wakePauses.filter((pause) => pause.threadId !== event.threadId);
      return { ...state, wakePauses: event.pause === null ? others : [...others, event.pause] };
    }
  }
}

/** Newest first, as a person works through them. */
export const openThreadPings = (
  state: ThreadPingsState | null,
  threadId: ThreadId,
): ReadonlyArray<ThreadPing> =>
  (state?.pings ?? [])
    .filter((ping) => ping.threadId === threadId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));

export const openThreadPingCount = (state: ThreadPingsState | null, threadId: ThreadId): number =>
  (state?.pings ?? []).reduce((count, ping) => count + (ping.threadId === threadId ? 1 : 0), 0);

export const threadWakePause = (
  state: ThreadPingsState | null,
  threadId: ThreadId,
): ThreadWakePause | null => state?.wakePauses.find((pause) => pause.threadId === threadId) ?? null;

export function createThreadPingEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-pings:live",
      tag: WS_METHODS.threadPingsSubscribe,
      transform: (events) =>
        events.pipe(
          Stream.mapAccum(
            () => EMPTY_THREAD_PINGS,
            (state, event) => {
              const next = applyThreadPingsEvent(state, event);
              return [next, [next]] as const;
            },
          ),
        ),
    }),
    read: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-pings:read",
      tag: WS_METHODS.threadPingsRead,
    }),
    closed: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-pings:closed",
      tag: WS_METHODS.threadPingsListClosed,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-pings:update",
      tag: WS_METHODS.threadPingsUpdate,
    }),
    setWakesPaused: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-pings:set-wakes-paused",
      tag: WS_METHODS.threadPingsSetWakesPaused,
    }),
    watches: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-event-subscriptions:list",
      tag: WS_METHODS.threadEventSubscriptionsList,
    }),
    removeWatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-event-subscriptions:delete",
      tag: WS_METHODS.threadEventSubscriptionsDelete,
    }),
  };
}
