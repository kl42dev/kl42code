import { ThreadId, ThreadPingId, type ThreadPing, type ThreadPingsEvent } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  applyThreadPingsEvent,
  EMPTY_THREAD_PINGS,
  openThreadPingCount,
  openThreadPings,
  threadWakePause,
} from "./threadPings.ts";

const one = ThreadId.make("thread:1");
const two = ThreadId.make("thread:2");

const ping = (id: string, patch: Partial<ThreadPing> = {}): ThreadPing => ({
  id: ThreadPingId.make(id),
  threadId: one,
  sourceKind: "hook",
  sourceId: null,
  who: "CI",
  why: "Build failed",
  payloadPreview: null,
  payloadBytes: 0,
  status: "open",
  deliveredAt: null,
  createdAt: "2027-01-02T12:00:00.000Z",
  updatedAt: "2027-01-02T12:00:00.000Z",
  resolvedAt: null,
  resolvedBy: null,
  resolutionNote: null,
  ...patch,
});

const after = (...events: ReadonlyArray<ThreadPingsEvent>) =>
  events.reduce(applyThreadPingsEvent, EMPTY_THREAD_PINGS);

it("keeps only open pings, newest first, and counts them per thread", () => {
  const state = after(
    { type: "snapshot", pings: [ping("a"), ping("b", { threadId: two })], wakePauses: [] },
    { type: "upserted", ping: ping("c", { createdAt: "2027-01-02T12:05:00.000Z" }) },
    { type: "upserted", ping: ping("a", { deliveredAt: "2027-01-02T12:01:00.000Z" }) },
    { type: "upserted", ping: ping("b", { threadId: two, status: "resolved" }) },
    { type: "removed", pingId: ThreadPingId.make("missing") },
  );
  expect(openThreadPings(state, one).map(({ id, deliveredAt }) => [id, deliveredAt])).toEqual([
    ["c", null],
    ["a", "2027-01-02T12:01:00.000Z"],
  ]);
  expect([openThreadPingCount(state, one), openThreadPingCount(state, two)]).toEqual([2, 0]);

  // A reopened ping comes back, and a deleted thread's pings go.
  const reopened = applyThreadPingsEvent(state, {
    type: "upserted",
    ping: ping("b", { threadId: two }),
  });
  expect(openThreadPingCount(reopened, two)).toBe(1);
  expect(
    openThreadPingCount(
      applyThreadPingsEvent(reopened, { type: "removed", pingId: ThreadPingId.make("b") }),
      two,
    ),
  ).toBe(0);
});

it("follows a thread's wake pause through pause, a new reason and resume", () => {
  const pause = (reason: string) => ({
    threadId: one,
    reason,
    pausedAt: "2027-01-02T12:00:00.000Z",
  });
  const paused = after(
    { type: "wakes", threadId: one, pause: pause("user") },
    { type: "wakes", threadId: one, pause: pause("breaker") },
  );
  expect(paused.wakePauses).toHaveLength(1);
  expect(threadWakePause(paused, one)?.reason).toBe("breaker");
  expect(threadWakePause(paused, two)).toBeNull();
  expect(
    threadWakePause(
      applyThreadPingsEvent(paused, { type: "wakes", threadId: one, pause: null }),
      one,
    ),
  ).toBeNull();
  expect(openThreadPingCount(null, one)).toBe(0);
});
