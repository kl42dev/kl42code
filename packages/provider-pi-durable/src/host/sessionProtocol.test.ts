import { CompactionTask } from "@earendil-works/pi-durable";
import { expect, it } from "@effect/vitest";
import type { PiDurableHostRecord } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";

import { hostSupported, resolveHostPaths, type HostPaths } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import { NATIVE_SESSIONS_FEATURE } from "../protocol/session.ts";
import { connectHost } from "../server/hostClient.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { serveHost } from "./main.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const live = it.live.skipIf(!hostSupported);
const offer = {
  ...V1_OFFER,
  data: [{ major: 1, minor: 1, features: [NATIVE_SESSIONS_FEATURE] }],
};

async function attach(
  paths: HostPaths,
  record: PiDurableHostRecord,
  mode: "current" | "existing-work" = "current",
) {
  const client = await connectHost(paths, record, offer);
  const close = async () => {
    client.close();
    await client.closed;
  };
  try {
    const attached = await client.request({
      kind: "attach",
      id: "attach",
      pin: record.runtime.pin,
      mode,
    });
    if (attached.kind !== "attach-reply") throw new Error("Expected controller generation");
    const { generation, admission } = attached;
    return {
      admission,
      async request(method: string, body: unknown) {
        const reply = await client.request({
          kind: "session",
          id: method,
          generation,
          method,
          body,
        });
        if (reply.kind !== "session-reply") throw new Error("Expected session reply");
        return reply.result;
      },
      detach: () => client.request({ kind: "detach", id: "detach", generation }),
      [Symbol.asyncDispose]: close,
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}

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
      await using controller = await attach(paths, host.record);
      await expect(controller.request("open", { binding })).rejects.toMatchObject({
        code: "incompatible-storage",
        libraryVersions: { stored: "1.6.0", current: "1.7.0" },
        message: expect.stringMatching(/1\.6\.0.*1\.7\.0/),
      });
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);

live("allows retry and explicit resume while an existing-work controller drains the host", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime(["A settled fixture answer."]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    let binding;
    let receipt;
    try {
      ({ binding } = await sessions.create(fixtureStorageId));
      await sessions.configure(binding, runtime.model);
      await sessions.submit(binding, fixtureInput);
      await sessions.withSession(binding, ({ conversation, context }) =>
        conversation.waitForIdle(context),
      );
      receipt = await sessions.lookupAdmission(binding, fixtureInput.identity.deliveryId);
      if (receipt === undefined) throw new Error("Expected the settled delivery receipt");
      await sessions.release(binding);
      await sessions.open(binding);
      await sessions.withSession(binding, ({ conversation, context }) =>
        conversation.commit(
          (tx) =>
            tx.createTask(
              CompactionTask,
              { reason: "manual" },
              { ownership: { kind: "conversation" } },
            ),
          context,
        ),
      );
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }

    const host = await serveHost(home.input, { native: runtime });
    try {
      const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
      {
        await using current = await attach(paths, host.record);
        await current.request("open", { binding });
        expect(await current.request("inspect", { binding })).toMatchObject({
          inspection: { scheduling: "paused" },
        });
        await current.detach();
      }
      await using draining = await attach(paths, host.record, "existing-work");
      expect(draining.admission).toBe("existing-work-only");
      await draining.request("open", { binding });
      await expect
        .soft(draining.request("submit", { binding, input: fixtureInput }))
        .resolves.toEqual({
          method: "submit",
          receipt,
        });
      await expect
        .soft(
          draining.request("submit", {
            binding,
            input: { ...fixtureInput, text: "Changed fixture." },
          }),
        )
        .rejects.toMatchObject({ code: "admission-conflict" });
      await expect(
        draining.request("submit", {
          binding,
          input: {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "new-delivery" },
          },
        }),
      ).rejects.toMatchObject({ code: "replacement-blocked" });
      await expect.soft(draining.request("resume", { binding })).resolves.toEqual({
        method: "resume",
        resumed: true,
      });
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);

live("drops a conversation's replay buffer when its last subscriber leaves", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const host = await serveHost(home.input, { native: await offlineRuntime([]) });
    try {
      const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
      await using controller = await attach(paths, host.record);
      const created = await controller.request("create", { storageId: fixtureStorageId });
      if (created.method !== "create") throw new Error("Expected a created binding");
      const { binding } = created;
      const first = await controller.request("subscribe", { binding, subscriptionId: "first" });
      if (first.method !== "subscribe" || first.status !== "snapshot") {
        throw new Error("Expected the initial snapshot");
      }
      const { cursor } = first;
      await expect(
        controller.request("subscribe", { binding, subscriptionId: "second", cursor }),
      ).resolves.toMatchObject({ status: "replay", cursor });
      await controller.request("unsubscribe", { subscriptionId: "first" });
      await expect(
        controller.request("subscribe", { binding, subscriptionId: "third", cursor }),
      ).resolves.toMatchObject({ status: "replay", cursor });
      await controller.request("unsubscribe", { subscriptionId: "second" });
      await controller.request("unsubscribe", { subscriptionId: "third" });

      await expect(
        controller.request("subscribe", { binding, subscriptionId: "fresh", cursor }),
      ).resolves.toEqual({ method: "subscribe", status: "resync-required" });
      await expect(
        controller.request("subscribe", { binding, subscriptionId: "fresh" }),
      ).resolves.toMatchObject({ status: "snapshot" });
    } finally {
      host.stop();
      await host.finished;
    }
  }),
);
