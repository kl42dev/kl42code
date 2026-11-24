import { CompactionTask, type TaskId } from "@earendil-works/pi-durable";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts";
import { PiDurableReply, type PiDurableHostRecord } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import pin from "../../runtime/pin.json" with { type: "json" };
import { hostSupported, resolveHostPaths, type HostPaths } from "../paths.ts";
import {
  admissionFingerprint,
  piDurableActionFingerprint,
  piDurableDecision,
  piDurableLinkedStartKey,
  protectedSteerFingerprint,
  piDurableWaitId,
} from "../protocol/admissionFingerprint.ts";
import { V1_OFFER } from "../protocol/management.ts";
import type { JsonlPeer } from "../protocol/peer.ts";
import { NATIVE_SESSION_OFFER } from "../protocol/session.ts";
import { connectHost } from "../server/hostClient.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  nativeStorageOwner,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeCodingExecution } from "./codingTools.ts";
import { serveHost } from "./main.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeSessionProtocol } from "./sessionProtocol.ts";
import { makeNativeSessions, verifiesCurrentRunOnlyWriter } from "./sessions.ts";

// The fixtures use private native storage and Unix sockets on supported Pi Durable host platforms.
const live = it.live.skipIf(!hostSupported);
const localStorage = it.live.skipIf(!hostSupported);
const decodeReply = Schema.decodeUnknownSync(PiDurableReply);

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

function checkLocalDecision(outcome: "applied" | "closed") {
  return Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([
      (_transcript, { reply, call }) => reply(call("needs_approval", {})),
      "The synthetic tool is settled.",
    ]);
    const execution = await makeCodingExecution(undefined, { offlineApprovalBridge: true });
    const owner = nativeStorageOwner(home.input);
    const protocol = makeSessionProtocol(owner, { ...runtime, execution });
    const closed = Promise.withResolvers<void>();
    let response: unknown;
    const peer: JsonlPeer = {
      closed: closed.promise,
      send: (value, flushed) => {
        response = value;
        flushed?.();
      },
      read: () => Promise.reject(new Error("Direct dispatch needs no network read")),
      close: () => {
        throw new Error("Direct dispatch needs no socket close");
      },
      flushAndClose: () => closed.resolve(),
    };
    const descriptor = { instanceModels: false, acknowledgeBoundStop: false };
    const first = protocol.controller(peer, descriptor);
    const current = protocol.controller(peer, descriptor);
    const guard = () => {};
    const request = async (
      controller: typeof first,
      generation: number,
      method: string,
      body: unknown,
    ) => {
      await controller.dispatch(
        { kind: "session", id: method, generation, method, body },
        guard,
        "open",
      );
      const reply = decodeReply(response);
      if (reply.kind !== "session-reply") throw new Error("Expected the direct session reply");
      return reply.result;
    };
    const work = protocol.work;
    try {
      const created = await request(first, 1, "create", {
        storageId: fixtureStorageId,
        execution: approvalExecution(home.input.paths.baseDir),
      });
      if (created.method !== "create") throw new Error("Expected a reserved root");
      const { binding } = created;
      await request(first, 1, "configure", { binding, model: runtime.model });
      const capabilities = { binding, capabilities: approvalCapabilities };
      await request(first, 1, "set-thread-capabilities", capabilities);
      const parked = Promise.withResolvers<void>();
      const observation = await work.withSession(binding, ({ harness, context }) =>
        harness.observeTaskGraph(
          {
            advance: (call) => {
              if (call.kind !== "value") return;
              if (
                Object.values(call.value.tasks).some(
                  (task) => task.kind === "pi.tool" && task.state.status === "sleeping",
                )
              )
                parked.resolve();
            },
            end: () => parked.reject(new Error("The fixture closed before parking its tool")),
          },
          context,
        ),
      );
      try {
        await request(first, 1, "submit", { binding, input: fixtureInput, policy: approvalPolicy });
        await parked.promise;
      } finally {
        observation.detach();
      }
      const pending = await request(first, 1, "pending-approvals", { binding });
      if (pending.method !== "pending-approvals" || pending.approvals[0] === undefined) {
        throw new Error("Expected the native approval to be parked");
      }
      const approval = pending.approvals[0];
      const waitIdentity = {
        environmentId: EnvironmentId.make("offline-approval"),
        instanceId: owner.record.instanceId,
        runId: fixtureInput.identity.runId,
        attemptId: fixtureInput.identity.attemptId,
        binding,
        taskId: approval.taskId,
        signal: "t3.approval:decision",
      };
      const wait = {
        ...waitIdentity,
        version: 1 as const,
        waitId: piDurableWaitId(waitIdentity),
        requestId: RuntimeRequestId.make("offline-approval-request"),
        permissionRevision: approval.permissionRevision,
        subject: approval.authorityId,
        actionFingerprint: piDurableActionFingerprint(approval.callId, approval.tool),
      };
      const decision = piDurableDecision(wait.waitId, "effect:fixture-response", "approve");
      const body = { wait, decision };
      expect(await request(first, 1, "lookup-decision", body)).toMatchObject({
        outcome: { kind: "absent" },
      });

      if (outcome === "closed") {
        expect(
          await work.withSession(binding, ({ harness, context }) =>
            harness.abortTask(approval.taskId as TaskId, context),
          ),
        ).toBe("marked");
        expect(
          await request(first, 1, "deliver-decision", { ...body, authorityGeneration: 1 }),
        ).toMatchObject({ outcome: { kind: "closed" } });
        return;
      }
      expect(
        await work.withApprovals(
          binding,
          (approvals, session) => approvals.deliverDecision(session, wait, decision, guard, true),
          guard,
        ),
      ).toEqual({ kind: "unavailable" });
      await expect(
        request(first, 1, "deliver-decision", { ...body, authorityGeneration: 2 }),
      ).rejects.toMatchObject({ code: "stale-controller" });
      first.revokeAuthority();
      expect(
        await request(first, 1, "deliver-decision", { ...body, authorityGeneration: 1 }),
      ).toMatchObject({ outcome: { kind: "revoked" } });
      expect(await request(current, 2, "lookup-decision", body)).toMatchObject({
        outcome: { kind: "absent" },
      });
      await request(current, 2, "set-thread-capabilities", capabilities);
      const receipt = { kind: "receipt", decision, outcome: "applied" };
      expect(
        await request(current, 2, "deliver-decision", { ...body, authorityGeneration: 2 }),
      ).toMatchObject({ outcome: receipt });
      await work.withSession(binding, ({ conversation, context }) =>
        conversation.waitForIdle(context),
      );
      current.revokeAuthority();
      expect(await request(current, 2, "lookup-decision", body)).toMatchObject({
        outcome: receipt,
      });
      expect(
        await request(current, 2, "deliver-decision", { ...body, authorityGeneration: 2 }),
      ).toMatchObject({ outcome: receipt });
      const competing = piDurableDecision(wait.waitId, decision.responseEffectId, "deny");
      expect(
        await request(current, 2, "deliver-decision", {
          wait,
          decision: competing,
          authorityGeneration: 2,
        }),
      ).toMatchObject({ outcome: { kind: "conflict" } });
      expect(runtime.calls()).toBe(2);
    } finally {
      closed.resolve();
      await work.interruptAndClose();
    }
  });
}

localStorage("looks up and commits a native decision once under checked authority", () =>
  checkLocalDecision("applied"),
);
localStorage("reports a closed native wait without applying its answer", () =>
  checkLocalDecision("closed"),
);

localStorage(
  "replays protected placement misses after restart without touching a foreign run",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const firstEntered = Promise.withResolvers<void>();
      const firstAnswer = Promise.withResolvers<string>();
      const secondEntered = Promise.withResolvers<void>();
      const secondAnswer = Promise.withResolvers<string>();
      const runtime = await offlineRuntime([
        () => {
          firstEntered.resolve();
          return firstAnswer.promise;
        },
        () => {
          secondEntered.resolve();
          return secondAnswer.promise;
        },
        "A locally sealed follow-up answered.",
      ]);
      const owner = nativeStorageOwner({
        ...home.input,
        runtime: {
          ...home.input.runtime,
          storage: { format: pin.protocol.storage.format, writer: pin.currentRunOnly.writer },
        },
      });
      const descriptor = { instanceModels: false, acknowledgeBoundStop: false };
      expect(verifiesCurrentRunOnlyWriter(owner.record.runtime)).toBe(true);
      const closed = Promise.withResolvers<void>();
      let response: unknown;
      const peer: JsonlPeer = {
        send(value) {
          response = value;
        },
        read: () => Promise.reject(new Error("Unexpected read")),
        close: () => {
          throw new Error("Direct dispatch needs no socket close");
        },
        flushAndClose: () => closed.resolve(),
        closed: closed.promise,
      };
      let protocol = makeSessionProtocol(owner, runtime);
      const request = async (method: string, body: unknown, currentRunOnly = true) => {
        const controller = protocol.controller(peer, { ...descriptor, currentRunOnly });
        await controller.dispatch(
          { kind: "session", id: method, generation: 1, method, body },
          () => {},
          "open",
        );
        const reply = decodeReply(response);
        if (reply.kind !== "session-reply") throw new Error("Expected a protected session reply");
        return reply.result;
      };
      try {
        const created = await request("create", { storageId: fixtureStorageId });
        if (created.method !== "create") throw new Error("Expected the native binding");
        const { binding } = created;
        const start = { ...fixtureInput, model: runtime.model };
        await request("submit", { binding, input: start });
        await firstEntered.promise;
        const steer = {
          version: 1 as const,
          identity: {
            ...start.identity,
            deliveryId: "protected-steer",
            messageId: "protected-message",
          },
          text: "Protected input.",
          target: {
            deliveryId: start.identity.deliveryId,
            fingerprint: admissionFingerprint(owner.record.instanceId, binding, start),
          },
        };
        await expect(
          request("submit-protected-steer", { binding, steer }, false),
        ).rejects.toMatchObject({
          code: "unsupported-operation",
        });
        expect(await request("submit-protected-steer", { binding, steer })).toMatchObject({
          proof: { kind: "admission", receipt: { status: "queued" } },
        });
        const linkedStart = {
          ...start,
          identity: {
            deliveryId: "separate-start-effect",
            runId: "follow-up-run",
            attemptId: "follow-up-attempt",
            providerTurnId: "follow-up-turn",
            messageId: steer.identity.messageId,
          },
          text: "Edited queued input.",
        };
        const localSeal = {
          version: 1,
          kind: "steer-seal",
          reason: "never-authorized",
          revision: 1,
          identity: steer.identity,
          binding,
          fingerprint: protectedSteerFingerprint(owner.record.instanceId, binding, steer),
          linkedStartKey: piDurableLinkedStartKey(steer.identity.deliveryId),
        };
        await expect(
          request("submit-linked-start", { binding, input: linkedStart, steerSeal: localSeal }),
        ).rejects.toMatchObject({ code: "admission-conflict" });
        firstAnswer.resolve("First root answered.");
        await protocol.work.withSession(binding, ({ conversation, context }) =>
          conversation.waitForIdle(context),
        );
        const lookup = {
          binding,
          deliveryId: steer.identity.deliveryId,
          fingerprint: protectedSteerFingerprint(owner.record.instanceId, binding, steer),
        };
        const sealed = await request("lookup-protected-steer", lookup);
        expect(sealed).toMatchObject({
          proof: {
            kind: "steer-seal",
            reason: "unplaced",
            linkedStartKey: piDurableLinkedStartKey(steer.identity.deliveryId),
          },
        });
        if (sealed.method !== "lookup-protected-steer" || sealed.proof?.kind !== "steer-seal") {
          throw new Error("Expected the original native seal");
        }
        await protocol.work.interruptAndClose();
        protocol = makeSessionProtocol(owner, runtime);
        await request("open", { binding });
        expect(await request("lookup-protected-steer", lookup)).toEqual(sealed);
        const late = (deliveryId: string) => ({
          ...steer,
          identity: { ...steer.identity, deliveryId, messageId: deliveryId },
        });
        expect(
          await request("submit-protected-steer", { binding, steer: late("idle") }),
        ).toMatchObject({
          proof: { kind: "steer-seal", reason: "idle" },
        });
        const linked = { binding, input: linkedStart, steerSeal: sealed.proof };
        const unavailable = {
          ...linkedStart,
          model: { ...runtime.model, modelId: "not-installed" },
        };
        await expect(
          request("submit-linked-start", { ...linked, input: unavailable }),
        ).rejects.toMatchObject({ code: "model-unavailable" });
        expect(
          await request("lookup-admission", {
            binding,
            deliveryId: unavailable.identity.deliveryId,
            fingerprint: admissionFingerprint(owner.record.instanceId, binding, unavailable),
          }),
        ).toMatchObject({ receipt: null });
        const accepted = await request("submit-linked-start", linked);
        await secondEntered.promise;
        expect(await request("submit-linked-start", linked)).toEqual(accepted);
        const observed = await protocol.work.observe(binding);
        try {
          expect(observed.feed.subscribe()).toMatchObject({
            status: "snapshot",
            receipts: expect.arrayContaining([
              expect.objectContaining({ deliveryId: linkedStart.identity.deliveryId }),
            ]),
          });
        } finally {
          await observed.release();
        }
        await expect(
          request("submit-linked-start", {
            ...linked,
            input: {
              ...linkedStart,
              identity: { ...linkedStart.identity, deliveryId: "competing-start-effect" },
            },
          }),
        ).rejects.toMatchObject({ code: "admission-conflict" });
        expect(
          await request("lookup-admission", {
            binding,
            deliveryId: linkedStart.identity.deliveryId,
            fingerprint: admissionFingerprint(owner.record.instanceId, binding, linkedStart),
          }),
        ).toMatchObject({
          receipt: { identity: linkedStart.identity, deliveryId: linkedStart.identity.deliveryId },
        });
        const foreign = late("foreign-steer");
        expect(await request("submit-protected-steer", { binding, steer: foreign })).toMatchObject({
          proof: { kind: "steer-seal", reason: "foreign-owner" },
        });
        await expect(
          request("submit-protected-steer", {
            binding,
            steer: { ...foreign, text: "Changed input." },
          }),
        ).rejects.toMatchObject({ code: "admission-conflict" });
        expect(await request("lookup-protected-steer", lookup)).toEqual(sealed);
        secondAnswer.resolve("Second root answered.");
        await protocol.work.withSession(binding, ({ conversation, context }) =>
          conversation.waitForIdle(context),
        );
        const localSteer = late("local-steer");
        const neverAuthorized = {
          ...localSeal,
          identity: localSteer.identity,
          fingerprint: protectedSteerFingerprint(owner.record.instanceId, binding, localSteer),
          linkedStartKey: piDurableLinkedStartKey(localSteer.identity.deliveryId),
        };
        const localStart = {
          ...linkedStart,
          identity: {
            deliveryId: "local-start-effect",
            runId: "local-start-run",
            attemptId: "local-start-attempt",
            providerTurnId: "local-start-turn",
            messageId: localSteer.identity.messageId,
          },
        };
        expect(
          await request("submit-linked-start", {
            binding,
            input: localStart,
            steerSeal: neverAuthorized,
          }),
        ).toMatchObject({ receipt: { identity: localStart.identity } });
        await protocol.work.withSession(binding, ({ conversation, context }) =>
          conversation.waitForIdle(context),
        );
        expect(
          await request("lookup-protected-steer", {
            binding,
            deliveryId: localSteer.identity.deliveryId,
            fingerprint: neverAuthorized.fingerprint,
          }),
        ).toMatchObject({ proof: neverAuthorized });
        expect(runtime.calls()).toBe(3);
      } finally {
        firstAnswer.resolve("Fixture cleanup.");
        secondAnswer.resolve("Fixture cleanup.");
        closed.resolve();
        await protocol.work.interruptAndClose();
      }
    }),
);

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
