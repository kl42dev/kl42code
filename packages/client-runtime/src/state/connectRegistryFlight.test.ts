import { describe, expect, it, vi } from "vite-plus/test";

import { createWsConnectRelayStore } from "../relay/wsConnectRelayStore.ts";
import { WsConnectRequestError } from "../relay/wsConnectHttp.ts";
import { AtomRegistry } from "effect/reactivity";
import { VerificationFlight } from "./connectRegistryAuthority.ts";
import { CANCELLED, STALE } from "./connectRegistryRequest.ts";

function controlledRead() {
  const started = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<number>();
  const plan = {
    request: (signal: AbortSignal, start: () => boolean) => {
      expect(start()).toBe(true);
      started.resolve(signal);
      return reply.promise;
    },
    complete: vi.fn(),
  };
  return { started: started.promise, reply, plan };
}

describe("Connect registry verification flight settlement", () => {
  it("ignores a same-plan result that resolved just before an invalidation", async () => {
    const oldReply = Promise.withResolvers<string>();
    const freshReply = Promise.withResolvers<string>();
    const oldStarted = Promise.withResolvers<void>();
    const published: Array<unknown> = [];
    let reads = 0;
    const plan = {
      request: (_signal: AbortSignal, start: () => boolean) => {
        expect(start()).toBe(true);
        if (++reads === 1) {
          oldStarted.resolve();
          return oldReply.promise;
        }
        return freshReply.promise;
      },
      complete: (result: unknown) => {
        published.push(result);
      },
    };
    const lane = new VerificationFlight<string, typeof plan>();
    const first = lane.read(plan);
    await oldStarted.promise;
    oldReply.resolve("obsolete");
    lane.invalidate();
    const second = lane.read(plan);
    freshReply.resolve("fresh");

    expect(await Promise.all([first, second])).toEqual(["fresh", "fresh"]);
    expect(reads).toBe(2);
    expect(published).toEqual([{ ok: true, value: "fresh" }]);
  });

  it.each(["invalidate", "reset"] as const)(
    "settles every waiter once on %s without a successor",
    async (method) => {
      const read = controlledRead();
      const lane = new VerificationFlight<number, typeof read.plan>();
      const settled = vi.fn();
      const direct = lane.read(read.plan).catch(settled);
      const observer = lane.read(read.plan, new AbortController().signal).catch(settled);
      const signal = await read.started;

      lane[method]();
      await Promise.all([direct, observer]);
      expect(signal.aborted).toBe(true);
      expect(settled.mock.calls).toEqual([[STALE], [STALE]]);
      expect(lane.pending).toBe(false);

      read.reply.resolve(42);
      await read.reply.promise;
      expect(read.plan.complete).not.toHaveBeenCalled();
    },
  );

  it("transfers each live waiter once to a successor and cancels only the withdrawn waiter", async () => {
    const first = controlledRead();
    const second = controlledRead();
    const lane = new VerificationFlight<number, typeof first.plan>();
    const observer = new AbortController();
    const settled = vi.fn();
    const inherited = lane.read(first.plan).then(settled);
    const withdrawn = lane.read(first.plan, observer.signal).catch(settled);
    const oldSignal = await first.started;

    lane.invalidate();
    const joined = lane.read(second.plan).then(settled);
    const newSignal = await second.started;
    observer.abort();
    await withdrawn;
    expect(oldSignal.aborted).toBe(true);
    expect(newSignal.aborted).toBe(false);

    first.reply.resolve(41);
    second.reply.resolve(42);
    await Promise.all([inherited, joined]);
    expect(settled.mock.calls).toEqual([[CANCELLED], [42], [42]]);
    expect(first.plan.complete).not.toHaveBeenCalled();
    expect(second.plan.complete).toHaveBeenCalledTimes(1);
    expect(lane.pending).toBe(false);
  });

  it("awaits WS session cleanup before rejecting either joined 401 caller", async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const rejected = vi.fn();
    const store = createWsConnectRelayStore(
      AtomRegistry.make(),
      () => client,
      () => "fixture",
      () => {
        cleanupStarted.resolve();
        return cleanup.promise;
      },
    );
    let requests = 0;
    const client = {
      discover: async () => ({ teamsV1: true as const }),
      listMyTeams: async () => {
        if (++requests === 1) throw new WsConnectRequestError({ status: 401 });
        return { teams: [] };
      },
    };
    const first = store.loadTeams("fixture").catch(rejected);
    const joined = store.loadTeams("fixture", true).catch(rejected);
    await cleanupStarted.promise;
    expect(await store.loadTeams("fixture", true)).toEqual({ teams: [] });
    expect(rejected).not.toHaveBeenCalled();
    cleanup.resolve();
    await Promise.all([first, joined]);
    expect(rejected.mock.calls).toEqual([
      [expect.objectContaining({ status: 401 })],
      [expect.objectContaining({ status: 401 })],
    ]);
  });
});
