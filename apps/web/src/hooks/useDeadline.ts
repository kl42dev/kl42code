import { deadlineStore } from "@t3tools/client-runtime/clock";
import { useState, useSyncExternalStore } from "react";

/** Re-renders once when `deadlineMs` (epoch ms) is reached; `null` never passes. */
export function useDeadlinePassed(deadlineMs: number | null): boolean {
  const store = deadlineStore(deadlineMs);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * `Date.now()` captured at mount and re-read when `deadlineMs` changes or
 * passes, so comparisons against the deadline flip exactly once.
 */
export function useNowAfter(deadlineMs: number | null): number {
  const passed = useDeadlinePassed(deadlineMs);
  const readNow = () => ({ deadlineMs, passed, nowMs: Date.now() });
  const [snapshot, setSnapshot] = useState(readNow);
  // The clock is read inside the updater: the compiler caches a bare
  // `Date.now()` in render once per instance, so a later adjustment would reuse
  // the first reading. React discards this render and re-runs with the update.
  if (snapshot.deadlineMs !== deadlineMs || snapshot.passed !== passed) setSnapshot(readNow);
  return snapshot.nowMs;
}

/**
 * A clock at or after `floorMs`, usually the minute tick, that also moves on at each deadline
 * `nextAfter` finds after it. The search starts from the latest time returned, so a second
 * deadline in the same minute, or a passed one that only now shows up, is not missed.
 */
export function useNowAfterEach(
  floorMs: number,
  nextAfter: (nowMs: number) => number | null,
): number {
  const [latestMs, setLatestMs] = useState(floorMs);
  const afterDeadlineMs = useNowAfter(nextAfter(Math.max(floorMs, latestMs)));
  const nowMs = Math.max(floorMs, afterDeadlineMs, latestMs);
  if (nowMs !== latestMs) setLatestMs(nowMs);
  return nowMs;
}
