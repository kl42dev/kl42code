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

export interface ComposerStopAnnouncementTracker {
  /** Returns true when `message` is new for this route/press cycle; passing null resets it. */
  readonly claim: (message: string | null) => boolean;
  readonly reset: () => void;
}

export function createComposerStopAnnouncementTracker(): ComposerStopAnnouncementTracker {
  let lastAnnounced: string | null = null;
  return {
    claim(message) {
      if (message === null) {
        lastAnnounced = null;
        return false;
      }
      if (lastAnnounced === message) return false;
      lastAnnounced = message;
      return true;
    },
    reset() {
      lastAnnounced = null;
    },
  };
}

export interface MobileComposerStopBinding {
  readonly snapshot: ComposerStopSnapshot;
  readonly announcementTracker?: ComposerStopAnnouncementTracker | null;
  readonly press: () => Promise<MobileComposerStopPressResult>;
  readonly dismiss: () => void;
}

export const EMPTY_COMPOSER_STOP_SNAPSHOT: ComposerStopSnapshot = {
  action: { kind: "none", enabled: false, reason: "no_work" },
  handlesPress: false,
  phase: "cleared",
  feedback: null,
  notice: null,
  canDismiss: false,
};

const NO_OP_SUBSCRIBE = () => () => {};
const GET_EMPTY_SNAPSHOT = () => EMPTY_COMPOSER_STOP_SNAPSHOT;
const announcementTrackers = new WeakMap<
  MobileComposerStopController,
  ComposerStopAnnouncementTracker
>();
const retainerCounts = new WeakMap<MobileComposerStopController, number>();
const snapshotReaders = new WeakMap<MobileComposerStopController, () => ComposerStopSnapshot>();

/**
 * Reuses the previous unowned snapshot when only unused `action` fields changed, so gate-off,
 * local-only, and retained capability-loss work transitions do not re-render the route or composer.
 */
function sameUnownedMobileStopSnapshot(
  previous: ComposerStopSnapshot,
  next: ComposerStopSnapshot,
): boolean {
  return (
    !previous.handlesPress &&
    !next.handlesPress &&
    previous.phase === next.phase &&
    previous.feedback === next.feedback &&
    previous.notice === next.notice &&
    previous.canDismiss === next.canDismiss
  );
}

function snapshotReaderFor(
  controller: MobileComposerStopController | null,
): () => ComposerStopSnapshot {
  if (controller === null) return GET_EMPTY_SNAPSHOT;
  let reader = snapshotReaders.get(controller);
  if (reader === undefined) {
    let last: ComposerStopSnapshot = EMPTY_COMPOSER_STOP_SNAPSHOT;
    reader = () => {
      const next = controller.getSnapshot();
      if (sameUnownedMobileStopSnapshot(last, next)) {
        return last;
      }
      last = sameUnownedMobileStopSnapshot(EMPTY_COMPOSER_STOP_SNAPSHOT, next)
        ? EMPTY_COMPOSER_STOP_SNAPSHOT
        : next;
      return last;
    };
    snapshotReaders.set(controller, reader);
  }
  return reader;
}

function announcementTrackerFor(
  controller: MobileComposerStopController | null,
): ComposerStopAnnouncementTracker | null {
  if (controller === null) return null;
  let tracker = announcementTrackers.get(controller);
  if (tracker === undefined) {
    tracker = createComposerStopAnnouncementTracker();
    announcementTrackers.set(controller, tracker);
  }
  return tracker;
}

function bindController(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"],
): MobileComposerStopController | null {
  if (thread === null) return null;
  return bindMobileComposerStop(appAtomRegistry, thread, { client: "mobile", access });
}

function useMobileComposerStop(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"] = "direct",
): {
  readonly controller: MobileComposerStopController | null;
  readonly snapshot: ComposerStopSnapshot;
} {
  const controller = bindController(thread, access);
  const snapshot = useSyncExternalStore(
    controller === null ? NO_OP_SUBSCRIBE : controller.subscribe,
    snapshotReaderFor(controller),
  );
  return { controller, snapshot };
}

export function useMobileComposerStopBinding(
  thread: ScopedThreadRef | null,
  access: RouteOptions["access"] = "direct",
): MobileComposerStopBinding {
  const { controller, snapshot } = useMobileComposerStop(thread, access);
  const announcementTracker = announcementTrackerFor(controller);
  return {
    snapshot,
    announcementTracker,
    press: () => {
      if (controller === null) {
        return Promise.resolve({ kind: "ignored", reason: "unbound" } as const);
      }
      const before = controller.getSnapshot();
      const pending = controller.press();
      const after = controller.getSnapshot();
      if (
        after.feedback !== before.feedback ||
        after.notice !== before.notice ||
        (before.phase !== "pending" && after.phase === "pending" && after.notice === null)
      ) {
        announcementTracker?.reset();
      }
      return pending;
    },
    dismiss: () => {
      announcementTracker?.reset();
      controller?.dismiss();
    },
  };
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
    const tracker = announcementTrackerFor(controller);
    retainerCounts.set(controller, (retainerCounts.get(controller) ?? 0) + 1);
    const unsubscribe = controller.subscribe(() => {
      if (controller.getSnapshot().feedback === null) {
        tracker?.reset();
      }
    });
    return () => {
      unsubscribe();
      const remaining = (retainerCounts.get(controller) ?? 1) - 1;
      if (remaining <= 0) {
        retainerCounts.delete(controller);
        tracker?.reset();
      } else {
        retainerCounts.set(controller, remaining);
      }
    };
  }, [controller]);
}

export type { ComposerStopController, ComposerStopSnapshot, RouteOptions };
