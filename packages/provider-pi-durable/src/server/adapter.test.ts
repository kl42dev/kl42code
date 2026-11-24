import { expect, it } from "@effect/vitest";
import { ChatImageAttachment, MessageId, ProviderTurnId, type ThreadId } from "@t3tools/contracts";
import type {
  PiDurableBinding,
  PiDurableFeedBody,
  PiDurableFeedFrame,
  PiDurableHistoryEntry,
  PiDurableSessionCommand,
  PiDurableSessionResult,
  PiDurableTaskView,
} from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { HostError } from "../protocol/management.ts";
import { MANAGEMENT_TIMEOUT_MS } from "../protocol/peer.ts";
import { NATIVE_SESSION_OFFER } from "../protocol/session.ts";
import { openFixtureSession } from "../testkit/adapterFixture.ts";
import { nativeFixtureInstanceId } from "../testkit/nativeFixture.ts";
import type { PiDurablePeer } from "./hostPeer.ts";
import { nativeBindingId } from "./nativeIds.ts";

const epoch = "00000000-0000-4000-8000-000000000001";

type Receipt = Extract<PiDurableSessionResult, { method: "submit" }>["receipt"];
const view = { tools: [], compactions: [], inbox: [], truncated: false } as const;
const graph = { tasks: [], truncated: false } as const;

function fixture(
  override?: (
    command: PiDurableSessionCommand,
    proceed: () => PiDurableSessionResult,
  ) => PiDurableSessionResult | Promise<PiDurableSessionResult> | undefined,
) {
  const commands: PiDurableSessionCommand[] = [];
  const listeners = new Set<(frame: PiDurableFeedFrame) => void>();
  const subscriptions = new Map<string, PiDurableBinding>();
  const receipts = new Map<string, Receipt>();
  const rows: PiDurableHistoryEntry[] = [];
  let sequence = 0;
  let nextReceiptId = 0;
  const idle = { scheduling: "running", tasks: [], submissions: [], truncated: false } as const;

  function execute(command: PiDurableSessionCommand): PiDurableSessionResult {
    switch (command.method) {
      case "create": {
        const binding = { storageId: command.body.storageId, conversationId: 1 };
        return { method: "create", binding, nativeThreadId: nativeBindingId(binding) };
      }
      case "open": {
        const { binding } = command.body;
        return { method: "open", binding, nativeThreadId: nativeBindingId(binding) };
      }
      case "inspect":
        return { method: "inspect", inspection: idle };
      case "subscribe":
        subscriptions.set(command.body.subscriptionId, command.body.binding);
        return {
          method: "subscribe",
          status: "snapshot",
          cursor: { epoch, sequence: ++sequence },
          committedEntry: rows.at(-1)?.id ?? 0,
          view,
          graph,
          receipts: [...receipts.values()],
        };
      case "unsubscribe":
        subscriptions.delete(command.body.subscriptionId);
        return { method: "unsubscribe" };
      case "submit": {
        const { input } = command.body;
        const receipt: Receipt = {
          id: ++nextReceiptId,
          mode: input.mode,
          identity: input.identity,
          deliveryId: input.identity.deliveryId,
          afterEntry: rows.at(-1)?.id ?? 0,
          status: "placed",
        };
        receipts.set(receipt.identity.deliveryId, receipt);
        return { method: "submit", receipt };
      }
      case "lookup-admission":
        return {
          method: "lookup-admission",
          receipt: receipts.get(command.body.deliveryId) ?? null,
        };
      case "abort": {
        const receipt = receipts.get(command.body.deliveryId ?? "");
        if (receipt === undefined || receipt.status === "done") {
          return { method: "abort", confirmed: false };
        }
        const aborted = { ...receipt, status: "unanswered", reason: "aborted" } as const;
        receipts.set(aborted.identity.deliveryId, aborted);
        publish({ type: "commit", receipts: [aborted], tasks: [], children: [] });
        return { method: "abort", confirmed: true };
      }
      case "history": {
        const { binding, query } = command.body;
        const barrier = query.through ?? rows.at(-1)?.id ?? 0;
        return {
          method: "history",
          page: {
            barrier,
            rows: rows
              .filter(
                ({ id, conversationId }) =>
                  conversationId === binding.conversationId &&
                  id > (query.after ?? 0) &&
                  id <= barrier,
              )
              .map((entry) => ({ entry, context: "active" })),
          },
        };
      }
      case "release":
        return { method: "release" };
      default:
        throw new Error(`Unexpected fixture command ${command.method}`);
    }
  }

  function makePeer() {
    let disconnected = false;
    const closed = Promise.withResolvers<void>();
    const peer: PiDurablePeer = {
      instanceId: nativeFixtureInstanceId,
      epoch,
      agreement: {
        management: 1,
        data: { state: "compatible", version: NATIVE_SESSION_OFFER.data[0]! },
      },
      closed: closed.promise,
      isClosed: () => disconnected,
      onFeed(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async request(command) {
        if (disconnected) throw new HostError({ code: "closed" });
        commands.push(command);
        return (override?.(command, () => execute(command)) ?? execute(command)) as never;
      },
    };
    return {
      peer,
      disconnect() {
        disconnected = true;
        subscriptions.clear();
        listeners.clear();
        closed.resolve();
      },
    };
  }
  let client = makePeer();

  function publish(body: PiDurableFeedBody, conversationId = 1) {
    const cursor = { epoch, sequence: ++sequence };
    for (const [subscriptionId, binding] of subscriptions) {
      if (binding.conversationId !== conversationId) continue;
      for (const listener of listeners) {
        listener({
          kind: "feed",
          subscriptionId,
          binding,
          cursor,
          committedEntry: rows.at(-1)?.id ?? 0,
          body,
        });
      }
    }
  }

  function complete(
    deliveryId: string,
    steerId?: string,
    send = true,
    toolResults: ReadonlyArray<PiDurableHistoryEntry> = [],
  ) {
    const receipt = receipts.get(deliveryId);
    if (receipt === undefined) throw new Error("Missing root receipt");
    const user = (receipt: Receipt): PiDurableHistoryEntry => ({
      id: (rows.at(-1)?.id ?? 0) + 1,
      kind: "user",
      identity: receipt.identity,
      conversationId: 1,
      blocks: [],
    });
    const start = rows.length;
    rows.push(user(receipt));
    const steer = steerId === undefined ? undefined : receipts.get(steerId);
    if (steer !== undefined) rows.push(user(steer));
    rows.push(...toolResults);
    const answer = rows.at(-1)!.id + 1;
    rows.push({
      id: answer,
      conversationId: 1,
      kind: "assistant",
      blocks: [{ type: "text", text: "Fixture answer." }],
    });
    const done = [receipt, ...(steer === undefined ? [] : [steer])].map((receipt) => ({
      ...receipt,
      answer,
      status: "done" as const,
    }));
    for (const receipt of done) receipts.set(receipt.identity.deliveryId, receipt);
    if (send) {
      publish({ type: "entries", entries: rows.slice(start) });
      publish({ type: "commit", receipts: done, tasks: [], children: [] });
    }
  }

  function invalidate(subscriptionId: string) {
    subscriptions.delete(subscriptionId);
    for (const listener of listeners) listener({ kind: "resync-required", subscriptionId });
  }

  return {
    connect: (expectedEpoch?: string) =>
      Effect.sync(() => {
        if (client.peer.isClosed()) {
          expect(expectedEpoch).toBe(epoch);
          client = makePeer();
        }
        return client.peer;
      }),
    disconnect: () => client.disconnect(),
    commands,
    complete,
    invalidate,
    publish,
    subscriptions,
  };
}

it.effect("rejects a start without a delivery ID and ignores controls for stale turns", () =>
  Effect.gen(function* () {
    const { connect, commands } = fixture();
    const { runtime, input, turn } = yield* openFixtureSession(connect);
    const providerThread = yield* runtime.ensureThread(input);
    const { deliveryRequestId, ...missingDelivery } = turn(providerThread);
    expect(deliveryRequestId).toBeDefined();
    expect(yield* Effect.flip(runtime.startTurn(missingDelivery))).toMatchObject({
      _tag: "ProviderAdapterTurnStartError",
      cause: { code: "unsupported-operation" },
    });

    const providerTurnId = ProviderTurnId.make("stale");
    expect(
      yield* Effect.flip(runtime.steerTurn({ ...missingDelivery, providerTurnId })),
    ).toMatchObject({ _tag: "ProviderAdapterSteerDeclinedError" });
    yield* runtime.interruptTurn({ providerThread, providerTurnId });
    expect(
      yield* runtime.forceStopTurn!({
        providerThread,
        runId: missingDelivery.runId,
        attemptId: missingDelivery.attemptId,
      }),
    ).toBe(false);
    expect(commands.map(({ method }) => method)).toEqual(["create", "inspect"]);
  }),
);

it.effect.each(["first submit", "first lookup", "retried steer"] as const)(
  "declines an absent steer definitely refused on %s and settles the root once",
  (path) =>
    Effect.gen(function* () {
      let submissions = 0;
      let lookupFailures = path === "retried steer" ? 1 : 0;
      const { connect, complete } = fixture((command) => {
        if (command.method === "lookup-admission" && command.body.deliveryId === "steer") {
          if (lookupFailures-- > 0) throw new HostError({ code: "unreachable" });
        }
        if (command.method === "submit" && command.body.input.mode === "steer") {
          if (++submissions === 1 && path !== "first submit")
            throw new HostError({ code: "timeout" });
          throw new HostError({ code: "session-busy" });
        }
      });
      const { runtime, input, turn } = yield* openFixtureSession(connect);
      const providerThread = yield* runtime.ensureThread(input);
      const root = turn(providerThread);
      yield* runtime.startTurn(root);
      const accepted = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((entry) => entry.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      const steer = {
        ...root,
        providerTurnId: accepted.providerTurn.id,
        deliveryRequestId: "steer",
        message: { ...root.message, text: "Steer", messageId: MessageId.make("steer-message") },
      };
      if (path === "retried steer") {
        expect(yield* Effect.flip(runtime.steerTurn(steer))).toMatchObject({
          _tag: "ProviderAdapterDeliveryUnknownError",
        });
        complete(root.deliveryRequestId!);
      }
      expect(yield* Effect.flip(runtime.steerTurn(steer))).toMatchObject({
        _tag: "ProviderAdapterSteerDeclinedError",
      });
      if (path !== "retried steer") complete(root.deliveryRequestId!);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      expect(events.filter((event) => event.type === "turn.terminal")).toMatchObject([
        { status: "completed", runOrdinal: 1 },
      ]);
      expect(yield* runtime.hasPendingBackgroundWork).toBe(false);
    }),
);

it.effect.each(["host resync", "local overflow"] as const)(
  "replaces an idle feed after %s before sending the next turn",
  (failure) =>
    Effect.gen(function* () {
      const { connect, commands, complete, invalidate, publish, subscriptions } = fixture();
      const { runtime, input, turn, terminal } = yield* openFixtureSession(connect);
      const providerThread = yield* runtime.ensureThread(input);
      const first = turn(providerThread);
      yield* runtime.startTurn(first);
      complete(first.deliveryRequestId!);
      expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
      const stale = [...subscriptions.keys()][0]!;
      if (failure === "host resync") invalidate(stale);
      else {
        for (let index = 0; index < 129; index++) publish({ type: "view", view });
      }
      const second = turn(providerThread, 2);
      yield* runtime.startTurn(second);
      expect([...subscriptions.keys()]).toHaveLength(1);
      expect(subscriptions.has(stale)).toBe(false);
      expect(commands.map(({ method }) => method).slice(-3)).toEqual([
        "unsubscribe",
        "subscribe",
        "submit",
      ]);
      complete(second.deliveryRequestId!);
      expect(Option.getOrThrow(yield* terminal(2))).toMatchObject({ status: "completed" });
    }),
);

it.effect.each([false, true])(
  "uses live message IDs in the snapshot (placed steer: %s)",
  (placedSteer) =>
    Effect.gen(function* () {
      const { connect, complete } = fixture();
      const { runtime, input, turn } = yield* openFixtureSession(connect);
      const providerThread = yield* runtime.ensureThread(input);
      const root = turn(providerThread);
      yield* runtime.startTurn(root);
      const accepted = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((entry) => entry.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      if (placedSteer) {
        yield* runtime.steerTurn({
          ...root,
          providerTurnId: accepted.providerTurn.id,
          deliveryRequestId: "placed-steer",
          message: { ...root.message, messageId: MessageId.make("placed-steer-message") },
        });
      }
      complete(root.deliveryRequestId!, placedSteer ? "placed-steer" : undefined);
      const live = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.filter((event) => event.type === "message.updated"),
        Stream.map((event) => event.message.id),
        Stream.runCollect,
      );
      expect(live).toHaveLength(1);
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      expect(snapshot.messages.map(({ id }) => id)).toEqual(live);
    }),
);

it.effect.each(["same-epoch reconnect", "same-ID retry"] as const)(
  "recovers an unconfirmed root admission through %s",
  (path) =>
    Effect.gen(function* () {
      let lookupsAvailable = false;
      let replacing = false;
      const subscribed = Promise.withResolvers<void>();
      const { connect, complete, disconnect, commands } = fixture((command, proceed) => {
        if (command.method === "submit" && !lookupsAvailable) {
          proceed();
          throw new HostError({ code: "timeout" });
        }
        if (command.method === "lookup-admission" && !lookupsAvailable)
          throw new HostError({ code: "unreachable" });
        if (command.method === "subscribe" && replacing) subscribed.resolve();
      });
      const { runtime, input, turn, terminal } = yield* openFixtureSession(connect);
      const providerThread = yield* runtime.ensureThread(input);
      const root = turn(providerThread);
      expect(yield* Effect.flip(runtime.startTurn(root))).toMatchObject({
        _tag: "ProviderAdapterDeliveryUnknownError",
      });
      complete(root.deliveryRequestId!);
      lookupsAvailable = true;

      if (path === "same-epoch reconnect") {
        replacing = true;
        disconnect();
        yield* Effect.promise(() => subscribed.promise);
      } else {
        expect(
          yield* Effect.flip(
            runtime.startTurn({
              ...root,
              message: { ...root.message, text: "Conflicting input" },
            }),
          ),
        ).toMatchObject({
          _tag: "ProviderAdapterTurnStartError",
          cause: { code: "admission-conflict" },
        });
        yield* runtime.startTurn(root);
      }
      const snap = yield* runtime.readThreadSnapshot({ providerThread });
      expect(snap.messages).toMatchObject([{ text: "Fixture answer." }]);
      expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
      expect(commands.filter(({ method }) => method === "submit")).toHaveLength(1);
      expect(commands.filter(({ method }) => method === "lookup-admission")).toHaveLength(2);
    }),
);

it.effect.each(["live feed", "history recovery", "owned child feed"] as const)(
  "publishes a partial tool image staging result through %s",
  (source) =>
    Effect.gen(function* () {
      const child = source === "owned child feed";
      const childAttached = Promise.withResolvers<void>();
      const { connect, complete, invalidate, publish, subscriptions } = fixture((command) => {
        if (command.method === "subscribe" && command.body.binding.conversationId === 2) {
          childAttached.resolve();
        }
      });
      const attachment = ChatImageAttachment.make({
        type: "image",
        id: "staged-image",
        name: "staged.png",
        mimeType: "image/png",
        sizeBytes: 24,
      });
      const attempts: Array<{ threadId: ThreadId; imageIndex: number }> = [];
      const bindingExecution = {
        cwd: "/fixture",
        environment: {},
        policy: { runtimeMode: "full-access", interactionMode: "default", fullAccessOptIn: true },
      } as const;
      const { runtime, input, turn } = yield* openFixtureSession(
        connect,
        {},
        {
          coding: {
            updatePolicy: () => Effect.void,
            prepareBinding: () => Effect.succeed(bindingExecution),
            withModelConfig: (_peer, _policy, use) =>
              use("65ec3842-90ca-4eea-9731-dff4d64a1b83", bindingExecution),
            prepareAttachments: ({ text }) => Effect.succeed({ text, attachments: [] }),
            stageInstructions: () => Effect.succeed("5823824b-e587-40ee-8988-18312b15758e"),
            stageToolImage: async (_peer, { threadId, imageIndex }) => {
              attempts.push({ threadId, imageIndex });
              if (imageIndex === 0) throw new HostError({ code: "attachment-missing" });
              return attachment;
            },
          },
        },
      );
      const providerThread = yield* runtime.ensureThread(input);
      const root = turn(providerThread);
      yield* runtime.startTurn(root);
      const toolResult = {
        id: 2,
        conversationId: child ? 2 : 1,
        kind: "tool-result",
        toolResult: { id: "read-1", name: "read", isError: false, diagnostics: [] },
        blocks: [
          { type: "text", text: "Tool result text." },
          { type: "image", mimeType: "image/png", imageIndex: 0 },
          { type: "image", mimeType: "image/png", imageIndex: 1 },
        ],
      } satisfies PiDurableHistoryEntry;
      if (child) {
        publish({
          type: "tasks",
          graph: {
            tasks: [
              {
                id: 10,
                kind: "fixture-child",
                status: "running",
                background: true,
                abortRequested: false,
                children: [2],
              },
            ],
            truncated: false,
          },
        });
        yield* Effect.promise(() => childAttached.promise);
        publish({ type: "entries", entries: [toolResult] }, 2);
      } else {
        complete(root.deliveryRequestId!, undefined, source === "live feed", [toolResult]);
        if (source === "history recovery") invalidate([...subscriptions.keys()][0]!);
      }
      const result = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn_item.updated"),
          Stream.filter(({ turnItem }) => turnItem.type === "dynamic_tool"),
          Stream.runHead,
        ),
      );
      expect(result).toMatchObject({
        turnItem: {
          status: "completed",
          output: {
            text: "Tool result text.",
            attachments: [attachment],
            imageStagingFailures: [{ imageIndex: 0, code: "attachment-missing" }],
          },
        },
      });
      expect(attempts).toEqual(
        [0, 1].map((imageIndex) => ({ threadId: result.turnItem.threadId, imageIndex })),
      );
    }),
);

it.effect.each(["resync", "reconnect"] as const)(
  "follows owned children discovered in a replacement snapshot on %s",
  (path) =>
    Effect.gen(function* () {
      let replacing = false;
      const childAttached = Promise.withResolvers<void>();
      const children: PiDurableTaskView = {
        tasks: [
          {
            id: 10,
            kind: "fixture-child",
            status: "running",
            background: true,
            abortRequested: false,
            children: [2],
          },
        ],
        truncated: false,
      };
      const { connect, complete, invalidate, disconnect, publish, subscriptions, commands } =
        fixture((command, proceed) => {
          if (command.method === "subscribe" && command.body.binding.conversationId === 2)
            childAttached.resolve();
          if (!replacing) return;
          if (
            path === "resync" &&
            command.method === "subscribe" &&
            command.body.binding.conversationId === 1
          ) {
            const base = proceed();
            if (base.method !== "subscribe" || base.status !== "snapshot")
              throw new Error("Missing root snapshot");
            return { ...base, graph: children };
          }
          if (command.method === "inspect" && command.body.taskId === 10) {
            const base = proceed();
            if (base.method !== "inspect") throw new Error("Missing owner inspection");
            return {
              ...base,
              inspection: {
                ...base.inspection,
                taskOutcome: { id: 10, kind: "fixture-child", status: "completed" },
              },
            };
          }
        });
      const { runtime, input, turn } = yield* openFixtureSession(connect);
      const providerThread = yield* runtime.ensureThread(input);
      const root = turn(providerThread);
      yield* runtime.startTurn(root);
      if (path === "reconnect") {
        publish({ type: "tasks", graph: children });
        yield* Effect.promise(() => childAttached.promise);
        yield* runtime.startTurn(root);
      }
      complete(root.deliveryRequestId!, undefined, false);
      replacing = true;
      if (path === "resync") invalidate([...subscriptions.keys()][0]!);
      else disconnect();

      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "subagent.updated",
            subagent: expect.objectContaining({ status: "completed" }),
          }),
          expect.objectContaining({ type: "background_work.updated", pending: false }),
          expect.objectContaining({ type: "turn.terminal", status: "completed" }),
        ]),
      );
      expect(
        commands.filter(
          (command) => command.method === "subscribe" && command.body.binding.conversationId === 2,
        ),
      ).toHaveLength(path === "reconnect" ? 2 : 1);
    }),
);

it.effect.each([
  ["interrupt", "unresolved steer"],
  ["force stop", "unresolved steer"],
  ["interrupt", "unconfirmed start"],
  ["force stop", "unconfirmed start"],
  ["interrupt", "unadmitted start"],
  ["force stop", "unadmitted start"],
  ["interrupt", "already completed unconfirmed start"],
] as const)("settles %s on a turn with an %s", ([action, scenario]) =>
  Effect.gen(function* () {
    const abortRequested = Promise.withResolvers<void>();
    const uncertainStart = scenario !== "unresolved steer";
    let providerTurnId: ProviderTurnId | undefined;
    let abortSent = false;
    const { connect, commands, complete } = fixture((command, proceed) => {
      if (command.method === "abort") {
        const reply = proceed();
        abortSent = true;
        abortRequested.resolve();
        return reply;
      }
      if (abortSent) return;
      if (command.method === "lookup-admission") throw new HostError({ code: "unreachable" });
      if (command.method !== "submit") return;
      const { input } = command.body;
      if (input.mode === "steer") throw new HostError({ code: "timeout" });
      providerTurnId = ProviderTurnId.make(input.identity.providerTurnId);
      if (!uncertainStart) return;
      if (scenario !== "unadmitted start") proceed();
      throw new HostError({ code: "timeout" });
    });
    const { runtime, input, turn } = yield* openFixtureSession(connect);
    const providerThread = yield* runtime.ensureThread(input);
    const root = turn(providerThread);
    if (uncertainStart) {
      expect(yield* Effect.flip(runtime.startTurn(root))).toMatchObject({
        _tag: "ProviderAdapterDeliveryUnknownError",
      });
      if (scenario === "already completed unconfirmed start") complete(root.deliveryRequestId!);
    } else {
      yield* runtime.startTurn(root);
      expect(
        yield* Effect.flip(
          runtime.steerTurn({
            ...root,
            providerTurnId: providerTurnId!,
            deliveryRequestId: "steer-lost",
            message: { ...root.message, text: "Steer", messageId: MessageId.make("steer-message") },
          }),
        ),
      ).toMatchObject({ _tag: "ProviderAdapterDeliveryUnknownError" });
    }

    const stopping =
      action === "interrupt"
        ? runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! })
        : runtime.forceStopTurn!(root);
    const task = yield* stopping.pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => abortRequested.promise);
    yield* TestClock.adjust(MANAGEMENT_TIMEOUT_MS);
    expect(yield* Fiber.join(task)).toMatchObject({
      _tag: "Success",
      success: action === "force stop" ? true : undefined,
    });
    expect(commands.filter(({ method }) => method === "abort")).toMatchObject([
      { body: { deliveryId: root.deliveryRequestId, background: action === "force stop" } },
    ]);
    expect(yield* runtime.hasPendingBackgroundWork).toBe(false);

    const next = turn(providerThread, 2);
    yield* runtime.startTurn(next);
    complete(next.deliveryRequestId!);
    const events = yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal" && event.runOrdinal === 2),
      Stream.runCollect,
    );
    expect(events.filter((event) => event.type === "turn.terminal")).toMatchObject([
      ...(scenario === "unadmitted start"
        ? []
        : [
            {
              runOrdinal: 1,
              status:
                scenario === "already completed unconfirmed start" ? "completed" : "interrupted",
            },
          ]),
      { runOrdinal: 2, status: "completed" },
    ]);
    expect(events.filter((event) => event.type === "steer.updated")).toHaveLength(0);
    expect(
      commands
        .filter((command) => command.method === "submit")
        .map(({ body }) => body.input.identity.deliveryId),
    ).toEqual([
      root.deliveryRequestId,
      ...(uncertainStart ? [] : ["steer-lost"]),
      next.deliveryRequestId,
    ]);
  }),
);

it.effect.each([
  ["interrupt", "missing terminal receipt"],
  ["force stop", "missing terminal receipt"],
  ["interrupt", "missing abort reply"],
  ["force stop", "missing abort reply"],
] as const)("bounds %s by the receipt deadline with a %s", ([action, scenario]) =>
  Effect.gen(function* () {
    const abortRequested = Promise.withResolvers<void>();
    const missingReply = Promise.withResolvers<PiDurableSessionResult>();
    let aborts = 0;
    const { connect, complete } = fixture((command) => {
      if (command.method !== "abort") return;
      abortRequested.resolve();
      if (++aborts === 1 && scenario === "missing abort reply") return missingReply.promise;
      return { method: "abort", confirmed: true };
    });
    const { runtime, input, turn, terminal } = yield* openFixtureSession(connect);
    const providerThread = yield* runtime.ensureThread(input);
    const root = turn(providerThread);
    yield* runtime.startTurn(root);
    const accepted = Option.getOrThrow(
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      ),
    );
    const stopping =
      action === "interrupt"
        ? runtime.interruptTurn({ providerThread, providerTurnId: accepted.providerTurn.id })
        : runtime.forceStopTurn!(root).pipe(Effect.asVoid);
    const task = yield* stopping.pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => abortRequested.promise);
    yield* TestClock.adjust(MANAGEMENT_TIMEOUT_MS);
    expect(yield* Fiber.join(task)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderAdapterInterruptTimeoutError", timeoutMs: MANAGEMENT_TIMEOUT_MS },
    });
    expect((yield* connect()).isClosed()).toBe(false);
    expect(yield* Effect.flip(runtime.startTurn(turn(providerThread, 2)))).toMatchObject({
      _tag: "ProviderAdapterTurnStartError",
      cause: { code: "session-busy" },
    });
    const retry = yield* runtime.forceStopTurn!(root).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    complete(root.deliveryRequestId!);
    expect(yield* Fiber.join(retry)).toBe(true);
    expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
  }),
);
