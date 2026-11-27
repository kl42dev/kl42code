import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import pin from "../../runtime/pin.json" with { type: "json" };
import { hostSupported } from "../paths.ts";
import {
  fixtureStorageId,
  nativeHome,
  nativeStorageOwner,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeNativeSessions, verifiesCurrentRunOnlyWriter } from "./sessions.ts";

vi.mock("@earendil-works/pi-durable", async (load) => ({
  ...(await load<typeof import("@earendil-works/pi-durable")>()),
  T3_CURRENT_RUN_ONLY: undefined,
}));

it.live.skipIf(!hostSupported)("rejects a patched writer claim without the native sentinel", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = nativeStorageOwner({
      ...home.input,
      runtime: {
        ...home.input.runtime,
        storage: { format: pin.protocol.storage.format, writer: pin.currentRunOnly.writer },
      },
    });
    expect(verifiesCurrentRunOnlyWriter(owner.record.runtime)).toBe(false);
    const sessions = makeNativeSessions(owner, await offlineRuntime([]));
    try {
      await expect(sessions.create(fixtureStorageId)).rejects.toMatchObject({
        code: "incompatible-storage",
      });
    } finally {
      await sessions.interruptAndClose();
    }
  }),
);
