import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { threadListV2RowIndex } from "../features/threads/threadListV2";
import { appAtomRegistry } from "./atom-registry";

interface ThreadListRevealRequest {
  readonly threadKey: string;
}

/** A thread the visible thread list should scroll to; the list clears it once handled. */
const threadListRevealRequestAtom = Atom.make<ThreadListRevealRequest | null>(null).pipe(
  Atom.keepAlive,
);

/** Asks the thread list to scroll to a thread, keyed like `scopedThreadKey`. */
export function requestThreadListReveal(threadKey: string) {
  appAtomRegistry.set(threadListRevealRequestAtom, { threadKey });
}

/**
 * Scrolls the visible thread list to a requested thread. A thread the list doesn't show, such as
 * one a search or project filter hides, leaves the list where it is.
 */
export function useThreadListRevealTarget(
  items: ReadonlyArray<{ readonly key: string }>,
  scrollToIndex: (index: number) => void,
  enabled = true,
) {
  const request = useAtomValue(threadListRevealRequestAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the list's imperative scroll when a reveal is requested from outside the list
  useEffect(() => {
    if (!enabled || request === null) return;
    appAtomRegistry.set(threadListRevealRequestAtom, null);
    const index = threadListV2RowIndex(items, request.threadKey);
    if (index !== -1) scrollToIndex(index);
  }, [enabled, items, request, scrollToIndex]);
}
