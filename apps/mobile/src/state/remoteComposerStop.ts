import type {
  ComposerStopController,
  ComposerStopSnapshot,
  RouteOptions,
} from "@t3tools/client-runtime/state/remote-composer-stop";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

import { appAtomRegistry } from "./atom-registry";
import { bindMobileComposerStop } from "./threads";

export type MobileComposerStopController = ReturnType<typeof bindMobileComposerStop>;
export type MobileComposerStopPressResult = Awaited<
  ReturnType<MobileComposerStopController["press"]>
>;

export interface MobileComposerStopBinding {
  readonly snapshot: ComposerStopSnapshot;
  readonly handlesPress: boolean;
  readonly press: () => Promise<MobileComposerStopPressResult>;
  readonly dismiss: () => void;
}

export const EMPTY_COMPOSER_STOP_SNAPSHOT: ComposerStopSnapshot = {
  action: { kind: "none", enabled: false, reason: "no_work" },
  phase: "cleared",
  feedback: null,
  notice: null,
  canDismiss: false,
};

export function composerStopHandlesPress(snapshot: ComposerStopSnapshot): boolean {
  return (
    snapshot.action.kind === "guarded_remote" ||
    snapshot.notice === "local_work" ||
    snapshot.notice === "unsupported"
  );
}

const NO_OP_SUBSCRIBE = () => () => {};
const NO_OP_LISTENER = () => {};
const GET_EMPTY_SNAPSHOT = () => EMPTY_COMPOSER_STOP_SNAPSHOT;

function bindController(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"],
): MobileComposerStopController | null {
  if (thread === null) return null;
  return bindMobileComposerStop(appAtomRegistry, thread, { client: "mobile", access });
}

export function useMobileComposerStop(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"] = "direct",
): {
  readonly controller: MobileComposerStopController | null;
  readonly snapshot: ComposerStopSnapshot;
  readonly handlesPress: boolean;
} {
  const controller = bindController(thread, access);
  const snapshot = useSyncExternalStore(
    controller === null ? NO_OP_SUBSCRIBE : controller.subscribe,
    controller === null ? GET_EMPTY_SNAPSHOT : controller.getSnapshot,
  );
  return { controller, snapshot, handlesPress: composerStopHandlesPress(snapshot) };
}

/**
 * Keeps one subscriber on the route's shared Stop controller without re-rendering the route shell.
 * Feedback survives composer/detail remounts and clears automatically when the thread route leaves.
 */
export function useRetainMobileComposerStop(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"] = "direct",
): void {
  const controller = bindController(thread, access);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the route's controller subscription across child remounts and tears down on thread exit
  useEffect(() => {
    if (controller === null) return;
    return controller.subscribe(NO_OP_LISTENER);
  }, [controller]);
}

export type { ComposerStopController, ComposerStopSnapshot, RouteOptions };
