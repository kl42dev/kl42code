import { CompactionTask } from "@earendil-works/pi-durable";
import { expect, it } from "@effect/vitest";
import type { PiDurableHostRecord } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";

import { hostSupported, resolveHostPaths, type HostPaths } from "../paths.ts";
import { admissionFingerprint } from "../protocol/admissionFingerprint.ts";
import { V1_OFFER } from "../protocol/management.ts";
import { NATIVE_SESSION_OFFER } from "../protocol/session.ts";
import { connectHost } from "../server/hostClient.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeCodingExecution } from "./codingTools.ts";
import { serveHost } from "./main.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const live = it.live.skipIf(!hostSupported || process.env.T3_TEST_PI_DURABLE_REPLAY_ONLY === "1");

async function attach(
  paths: HostPaths,
  record: PiDurableHostRecord,
  mode: "current" | "existing-work" = "current",
) {
  const client = await connectHost(paths, record, NATIVE_SESSION_OFFER);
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
      onFeed: client.onFeed,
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
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const runtime = await offlineRuntime([
      "A settled fixture answer.",
      () => {
        entered.resolve();
        return finish.promise;
      },
    ]);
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
      receipt = await sessions.lookupAdmission(
        binding,
        fixtureInput.identity.deliveryId,
        admissionFingerprint(home.input.instanceId, binding, fixtureInput),
      );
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
        const sibling = await current.request("create", {
          storageId: "01234567-89ab-4def-8123-456789abcdee",
        });
        if (sibling.method !== "create") throw new Error("Missing sibling binding");
        await current.request("submit", {
          binding: sibling.binding,
          input: { ...fixtureInput, model: runtime.model },
        });
        await entered.promise;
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
      finish.resolve("The sibling finished.");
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

const approvalPolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;
const approvalCapabilities = {
  threadId: "approval-fixture",
  authorityId: "65ec3842-90ca-4eea-9731-dff4d64a1b83",
  permissionRevision: "5823824b-e587-40ee-8988-18312b15758e",
  mcp: true,
  approvals: true,
  tools: ["needs_approval"],
};
const approvalExecution = (cwd: string) => ({
  cwd,
  environment: { T3CODE_THREAD_ID: approvalCapabilities.threadId },
  policy: approvalPolicy,
});

live("blocks a new approval if the controller detaches before the tool call", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const runtime = await offlineRuntime([
      async (_transcript, { reply, call }) => {
        entered.resolve();
        await proceed.promise;
        return reply(call("needs_approval", {}));
      },
      "The offline turn is settled.",
    ]);
    const host = await serveHost(home.input, {
      native: {
        ...runtime,
        execution: await makeCodingExecution(undefined, { offlineApprovalBridge: true }),
      },
    });
    const execution = approvalExecution(home.input.paths.baseDir);
    try {
      const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
      await using first = await attach(paths, host.record);
      const created = await first.request("create", { storageId: fixtureStorageId, execution });
      if (created.method !== "create") throw new Error("Expected a binding");
      const { binding } = created;
      await first.request("configure", { binding, model: runtime.model });
      await first.request("set-thread-capabilities", {
        binding,
        capabilities: approvalCapabilities,
      });
      await first.request("submit", { binding, input: fixtureInput, policy: approvalPolicy });
      await entered.promise;
      await first.detach();

      await using observer = await attach(paths, host.record);
      await observer.request("open", { binding, execution });
      const outcome = Promise.withResolvers<"parked" | "settled">();
      observer.onFeed((frame) => {
        if (frame.kind !== "feed") return;
        if (
          frame.body.type === "tasks" &&
          frame.body.graph.tasks.some(
            ({ kind, status }) => kind === "pi.tool" && status === "sleeping",
          )
        )
          outcome.resolve("parked");
        if (
          frame.body.type === "commit" &&
          frame.body.receipts.some(({ status }) => status === "done" || status === "unanswered")
        )
          outcome.resolve("settled");
      });
      await observer.request("subscribe", { binding, subscriptionId: "after-detach" });
      proceed.resolve();
      expect(await outcome.promise).toBe("settled");
      expect(await observer.request("pending-approvals", { binding })).toMatchObject({
        approvals: [],
      });
      const history = await observer.request("history", { binding, query: {} });
      if (history.method !== "history") throw new Error("Expected committed history");
      const result = history.page.rows.find(({ entry }) => entry.kind === "tool-result")?.entry;
      expect(result).toMatchObject({
        toolResult: { name: "needs_approval", isError: true },
        blocks: [{ type: "text", text: expect.stringContaining("approval-authority-unavailable") }],
      });
    } finally {
      proceed.resolve();
      host.stop();
      await host.finished;
    }
  }),
);

live(
  "reissues a parked approval to a new controller and settles only under the matching thread authority",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const runtime = await offlineRuntime([
        (_transcript, { reply, call }) => reply(call("needs_approval", {})),
        "The offline approval is settled.",
      ]);
      const native = {
        ...runtime,
        execution: await makeCodingExecution(undefined, { offlineApprovalBridge: true }),
      };
      const host = await serveHost(home.input, { native });
      const policy = approvalPolicy;
      const capabilities = approvalCapabilities;
      const execution = approvalExecution(home.input.paths.baseDir);
      try {
        const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
        await using first = await attach(paths, host.record);
        const created = await first.request("create", { storageId: fixtureStorageId, execution });
        if (created.method !== "create") throw new Error("Expected a binding");
        const { binding } = created;
        await first.request("configure", { binding, model: runtime.model });
        await first.request("set-thread-capabilities", { binding, capabilities });

        const parked = Promise.withResolvers<void>();
        first.onFeed((frame) => {
          if (frame.kind !== "feed") return;
          if (
            frame.body.type === "tasks" &&
            frame.body.graph.tasks.some(
              ({ kind, status }) => kind === "pi.tool" && status === "sleeping",
            )
          )
            parked.resolve();
          if (
            frame.body.type === "commit" &&
            frame.body.receipts.some(({ status }) => status === "done" || status === "unanswered")
          )
            parked.reject(new Error("The turn settled before its tool parked"));
        });
        await first.request("subscribe", { binding, subscriptionId: "before-detach" });
        await first.request("submit", { binding, input: fixtureInput, policy });
        await parked.promise;
        const pending = await first.request("pending-approvals", { binding });
        if (pending.method !== "pending-approvals" || pending.approvals.length !== 1) {
          throw new Error("Expected one parked approval");
        }
        const approval = pending.approvals[0]!;
        expect(approval).toMatchObject({
          binding,
          threadId: capabilities.threadId,
          authorityId: capabilities.authorityId,
          permissionRevision: capabilities.permissionRevision,
          tool: "needs_approval",
        });
        await first.detach();

        await using second = await attach(paths, host.record);
        await second.request("open", { binding, execution });
        expect(await second.request("pending-approvals", { binding })).toEqual(pending);
        const resolve = { approval, decision: "approve" };
        await expect(second.request("resolve-approval", resolve)).rejects.toMatchObject({
          code: "approval-authority-unavailable",
        });
        await second.request("set-thread-capabilities", { binding, capabilities });
        await expect(
          second.request("resolve-approval", {
            ...resolve,
            approval: { ...approval, permissionRevision: capabilities.authorityId },
          }),
        ).rejects.toMatchObject({ code: "approval-authority-unavailable" });
        expect(runtime.calls()).toBe(1);

        const settled = Promise.withResolvers<void>();
        second.onFeed((frame) => {
          if (
            frame.kind === "feed" &&
            frame.body.type === "commit" &&
            frame.body.receipts.some(({ status }) => status === "done" || status === "unanswered")
          )
            settled.resolve();
        });
        await second.request("subscribe", { binding, subscriptionId: "after-detach" });
        expect(await second.request("resolve-approval", resolve)).toEqual({
          method: "resolve-approval",
          state: "delivered",
        });
        const duplicate = await second.request("resolve-approval", {
          ...resolve,
          decision: "deny",
        });
        expect(duplicate).toMatchObject({
          method: "resolve-approval",
          state: expect.stringMatching(/^(duplicate|closed)$/),
        });
        await settled.promise;
        expect(runtime.calls()).toBe(2);
        const history = await second.request("history", { binding, query: {} });
        if (history.method !== "history") throw new Error("Expected committed history");
        const results = history.page.rows.filter(({ entry }) => entry.kind === "tool-result");
        expect(results).toHaveLength(1);
        expect(results[0]?.entry).toMatchObject({
          toolResult: { name: "needs_approval", isError: false },
        });
        await second.request("set-thread-capabilities", { binding, capabilities: null });
        await expect(second.request("resolve-approval", resolve)).rejects.toMatchObject({
          code: "approval-authority-unavailable",
        });
      } finally {
        host.stop();
        await host.finished;
      }
    }),
);
