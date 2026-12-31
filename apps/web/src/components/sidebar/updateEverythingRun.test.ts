import { EnvironmentId, ServerSelfUpdateError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import {
  setUpdateEverythingRun,
  startDesktopUpdateLaunchNotice,
  updateEverythingRunAtom,
} from "./updateEverythingRun";

function relaunchWhileRestarting(environmentId: EnvironmentId) {
  const now = 1_800_000_000_000;
  vi.useFakeTimers({ now });
  const store = new Map([
    [
      "t3code:update-everything-result:v1",
      JSON.stringify({
        savedAt: now,
        localVersion: null,
        updatedServers: 0,
        updatedProviders: 0,
        failures: [],
        handedOff: [{ environmentId, label: "Slow", targetVersion: "9.9.9", startedAt: now }],
      }),
    ],
  ]);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => store.delete(key),
    },
  });
  return startDesktopUpdateLaunchNotice();
}

describe("startDesktopUpdateLaunchNotice", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setUpdateEverythingRun(() => null);
  });

  it("shows a restarting machine after a relaunch until its server answers", async () => {
    const outcome = Deferred.makeUnsafe<void, ServerSelfUpdateError>();
    using follow = vi
      .spyOn(serverEnvironment.resumeServerUpdate, "run")
      .mockReturnValue(Deferred.await(outcome));
    const environmentId = EnvironmentId.make("slow-machine");
    const stop = relaunchWhileRestarting(environmentId);
    const machine = () => appAtomRegistry.get(updateEverythingRunAtom)?.machines[0];
    try {
      expect(follow.mock.calls[0]?.[1]).toMatchObject({
        environmentId,
        result: { targetVersion: "9.9.9" },
      });
      expect(machine()).toMatchObject({ handedOffVersion: "9.9.9", result: null });

      Deferred.doneUnsafe(
        outcome,
        Effect.fail(new ServerSelfUpdateError({ reason: "it did not start" })),
      );
      await vi.waitFor(() =>
        expect(machine()).toMatchObject({
          result: "failed",
          failure: "Server update failed: it did not start",
        }),
      );
    } finally {
      stop();
    }
  });
});
