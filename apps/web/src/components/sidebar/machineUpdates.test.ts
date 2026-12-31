import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";
import {
  decideRunningWork,
  type MachineUpdateSteps,
  startLocalUpdate,
  startMachineUpdate,
} from "./machineUpdates";
import type { UpdateEverythingRun } from "./updateEverything.logic";
import { setUpdateEverythingRun, updateEverythingRunAtom } from "./updateEverythingRun";

vi.mock("../ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/toast")>()),
  toastManager: { add: vi.fn() },
}));

const STUDIO = EnvironmentId.make("studio");
const RACK = EnvironmentId.make("rack");
const UPDATED: ServerUpdateOutcome = { status: "updated" };

const currentRun = () => appAtomRegistry.get(updateEverythingRunAtom);
const untilRun = (predicate: (run: UpdateEverythingRun | null) => boolean) =>
  new Promise<void>((resolve) => {
    const stop = appAtomRegistry.subscribe(
      updateEverythingRunAtom,
      (run) => {
        if (!predicate(run)) return;
        queueMicrotask(() => stop());
        resolve();
      },
      { immediate: true },
    );
  });

/** A machine whose running work, provider install and restart the test settles by hand. */
function host(id: EnvironmentId, busy = false) {
  const state = { busy, listed: true };
  const restarts: Array<{ readonly force: boolean }> = [];
  const watchers: Array<() => void> = [];
  let finishRestart: (outcome: ServerUpdateOutcome) => void = () => {};
  let becomeIdle: () => void = () => {};
  const steps: MachineUpdateSteps = {
    restart: (options) => {
      restarts.push(options);
      for (const notify of watchers.splice(0)) notify();
      return new Promise((resolve) => (finishRestart = resolve));
    },
    hasRunningWork: async () => state.busy,
    seesRunningWork: async () => state.listed,
    whenIdle: () => new Promise((resolve) => (becomeIdle = resolve)),
  };
  const target: ServerUpdateTarget = {
    environmentId: id,
    serverLabel: id,
    selfUpdate: "boot-service",
    targetVersion: "9.9.9",
  };
  return {
    state,
    restarts,
    restarted: async (times = 1) => {
      while (restarts.length < times) {
        await new Promise<void>((resolve) => watchers.push(resolve));
      }
    },
    start: (overrides: Partial<MachineUpdateSteps> = {}) =>
      startMachineUpdate(
        { environmentId: id, label: id, server: target, fromVersion: null, providers: [] },
        { ...steps, ...overrides },
      ),
    finish: (outcome: ServerUpdateOutcome) => finishRestart(outcome),
    idle: () => {
      state.busy = false;
      becomeIdle();
    },
  };
}

const entryIn = (run: UpdateEverythingRun | null, id: EnvironmentId) =>
  run?.machines.find((machine) => machine.environmentId === id);
const waitingFor = (id: EnvironmentId, wait: "decision" | "idle" | null) =>
  untilRun((run) => entryIn(run, id)?.waitingFor === wait);
const settled = (id: EnvironmentId) =>
  untilRun((run) => (entryIn(run, id)?.result ?? null) !== null);

describe("startMachineUpdate", () => {
  afterEach(() => setUpdateEverythingRun(() => null));

  it("restarts an idle machine while a busy one waits for its own decision", async () => {
    const studio = host(STUDIO, true);
    const rack = host(RACK);
    studio.start();
    rack.start();

    await rack.restarted();
    await waitingFor(STUDIO, "decision");
    expect(studio.restarts).toEqual([]);
    expect(rack.restarts).toEqual([{ force: false }]);

    decideRunningWork(STUDIO, "force");
    await studio.restarted();
    expect(studio.restarts).toEqual([{ force: true }]);
  });

  it("does not start a machine twice", async () => {
    const studio = host(STUDIO);
    expect(studio.start()).toBe(true);
    expect(studio.start()).toBe(false);
    await studio.restarted();
    expect(studio.start()).toBe(false);
    expect(studio.restarts).toHaveLength(1);
  });

  it("updates by itself once the work finishes, and never forces it", async () => {
    const studio = host(STUDIO, true);
    studio.start();
    await waitingFor(STUDIO, "decision");
    decideRunningWork(STUDIO, "idle");
    await waitingFor(STUDIO, "idle");
    expect(studio.restarts).toEqual([]);

    studio.idle();
    await studio.restarted();
    expect(studio.restarts).toEqual([{ force: false }]);
  });

  it("can still force or drop an update that waits for idle", async () => {
    const studio = host(STUDIO, true);
    const rack = host(RACK, true);
    for (const [id, machine] of [
      [STUDIO, studio],
      [RACK, rack],
    ] as const) {
      machine.start();
      await waitingFor(id, "decision");
      decideRunningWork(id, "idle");
      await waitingFor(id, "idle");
    }
    decideRunningWork(STUDIO, "force");
    decideRunningWork(RACK, "skip");

    await studio.restarted();
    expect(studio.restarts).toEqual([{ force: true }]);
    await untilRun((run) => entryIn(run, RACK) === undefined);
    expect(rack.restarts).toEqual([]);
  });

  it("asks when the server refuses because work this app cannot see is running", async () => {
    const studio = host(STUDIO);
    studio.start();
    await studio.restarted();
    Object.assign(studio.state, { busy: true, listed: false });
    studio.finish({ status: "busy", message: "work is running" });
    await waitingFor(STUDIO, "decision");
    expect(entryIn(currentRun(), STUDIO)).toMatchObject({
      result: null,
      refusal: "work is running",
    });
    // Nothing here can tell when that work ends, so waiting for it only asks again.
    decideRunningWork(STUDIO, "idle");
    await waitingFor(STUDIO, null);
    await waitingFor(STUDIO, "decision");

    decideRunningWork(STUDIO, "force");
    await studio.restarted(2);
    expect(studio.restarts[1]).toEqual({ force: true });
  });

  it("installs providers before the restart and keeps their failure after it", async () => {
    const studio = host(STUDIO);
    let providerDone = () => {};
    let finishProviders: (failure: string) => void = () => {};
    studio.start({
      updateProviders: (onProviderDone) =>
        new Promise((resolve) => {
          providerDone = onProviderDone;
          finishProviders = (line) => resolve([{ status: "failed", line }]);
        }),
    });
    await untilRun((run) => entryIn(run, STUDIO)?.updatesProviders === true);
    expect(entryIn(currentRun(), STUDIO)?.progressAt).toBeUndefined();
    providerDone();
    expect(entryIn(currentRun(), STUDIO)?.progressAt).toBeDefined();
    expect(studio.restarts).toEqual([]);

    finishProviders("Codex: no space left");
    await studio.restarted();
    studio.finish(UPDATED);
    await settled(STUDIO);
    expect(entryIn(currentRun(), STUDIO)).toMatchObject({
      result: "failed",
      failure: "Codex: no space left",
      server: null,
    });
  });

  it("settles as failed when a step throws", async () => {
    host(STUDIO).start({ restart: () => Promise.reject(new Error("boom")) });
    await settled(STUDIO);
    expect(entryIn(currentRun(), STUDIO)).toMatchObject({ result: "failed", failure: "boom" });
  });
});

describe("startLocalUpdate", () => {
  afterEach(() => {
    vi.useRealTimers();
    setUpdateEverythingRun(() => null);
  });

  function localApp(busy = false) {
    const state = { busy };
    const install = vi.fn(async () => true);
    return {
      state,
      install,
      start: () =>
        startLocalUpdate("9.9.9", {
          install,
          hasRunningWork: async () => state.busy,
          seesRunningWork: async () => state.busy,
          whenIdle: () => new Promise(() => {}),
        }),
    };
  }

  it("installs only after every other machine settled, and after the countdown", async () => {
    vi.useFakeTimers();
    const studio = host(STUDIO);
    const app = localApp();
    studio.start();
    const finished = app.start();
    await studio.restarted();
    expect(currentRun()?.phase).toBe("updating");

    studio.finish(UPDATED);
    await untilRun((run) => run?.phase === "countdown");
    expect(app.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await finished;
    expect(app.install).toHaveBeenCalledOnce();
  });

  it("asks about work that started during the countdown", async () => {
    vi.useFakeTimers();
    const app = localApp();
    const finished = app.start();
    await untilRun((run) => run?.phase === "countdown");
    app.state.busy = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await untilRun((run) => run?.localWaitingFor === "decision");
    expect(app.install).not.toHaveBeenCalled();
    decideRunningWork(null, "skip");
    await finished;
  });

  it("asks before it stops work on this computer, and drops the restart on skip", async () => {
    const app = localApp(true);
    const finished = app.start();
    await untilRun((run) => run?.localWaitingFor === "decision");
    decideRunningWork(null, "skip");
    await finished;
    expect(app.install).not.toHaveBeenCalled();
    expect(currentRun()).toBeNull();
  });
});
