import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { hostSupported, resolveHostPaths } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import { NATIVE_SESSIONS_FEATURE } from "../protocol/session.ts";
import { connectHost } from "../server/hostClient.ts";
import { fixtureStorageId, nativeHome, offlineRuntime } from "../testkit/nativeFixture.ts";
import { serveHost } from "./main.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const live = it.live.skipIf(!hostSupported);
const offer = {
  ...V1_OFFER,
  data: [{ major: 1, minor: 1, features: [NATIVE_SESSIONS_FEATURE] }],
};

live("reports both library versions when the host rejects an unlisted upgrade", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    let binding;
    try {
      ({ binding } = await sessions.create(fixtureStorageId));
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }

    const host = await serveHost(
      { ...home.input, runtime: { ...home.input.runtime, piDurableVersion: "1.7.0" } },
      { native: runtime },
    );
    try {
      const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
      const client = await connectHost(paths, host.record, offer);
      try {
        const attached = await client.request({
          kind: "attach",
          id: "attach",
          pin: host.record.runtime.pin,
          mode: "current",
        });
        if (attached.kind !== "attach-reply") throw new Error("Expected controller generation");
        await expect(
          client.request({
            kind: "session",
            id: "open",
            generation: attached.generation,
            method: "open",
            body: { binding },
          }),
        ).rejects.toMatchObject({
          code: "incompatible-storage",
          libraryVersions: { stored: "1.6.0", current: "1.7.0" },
          message: expect.stringMatching(/1\.6\.0.*1\.7\.0/),
        });
      } finally {
        client.close();
        await client.closed;
      }
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);
