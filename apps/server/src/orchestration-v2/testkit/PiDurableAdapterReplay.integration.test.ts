import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderReplayTranscript } from "@t3tools/contracts";
import {
  PiDurableFeedFrame,
  type PiDurableDeliveryIdentity,
  type PiDurableHistoryQuery,
  type PiDurableSessionCommand,
  type PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";
import * as CoreAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  HostError,
  PI_DURABLE_DRIVER,
  makePiDurableSessionRuntime,
  type PiDurablePeer,
} from "@t3tools/provider-pi-durable/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Schema from "effect/Schema";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as Orchestrator from "../Orchestrator.ts";
import { EffectOutboxV2 } from "../EffectOutbox.ts";
import { readReplayFixtureTranscript } from "./ProviderReplayFixtures.ts";
import {
  layerProviderReplay,
  type OrchestratorV2ProviderReplayHarness,
} from "./ProviderReplayHarness.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import { materializeFixtureInput } from "./fixtures/shared.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

const modelSelection = { instanceId: ProviderInstanceId.make("piDurable"), model: "offline" };
const workspace = new URL(
  "../../../../../packages/provider-pi-durable/src/testkit/traces/",
  import.meta.url,
);
const projection = {
  derive,
  makeProviderFailure,
  makeProviderRetryTurnItem,
  makeSubagentChildThread,
};
const isFeed = Schema.is(PiDurableFeedFrame);
const epoch = "00000000-0000-4000-8000-000000000001";

function replayPeer(
  transcript: ProviderReplayTranscript,
  loss: "none" | "reply" | "connection" | "refusal" | "compact" | "reconnect",
) {
  const frames = transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" && isFeed(entry.frame) && entry.frame.kind === "feed"
      ? [entry.frame]
      : [],
  );
  const listeners = new Set<(frame: PiDurableFeedFrame) => void>();
  const called: PiDurableDeliveryIdentity[] = [];
  const lookedUp: string[] = [];
  const attachments: string[] = [];
  const historyQueries: PiDurableHistoryQuery[] = [];
  const closed = Promise.withResolvers<void>();
  let disconnected = false;
  let receipt: Extract<PiDurableSessionResult, { method: "submit" }>["receipt"] | undefined;
  let subscriptionId: string | undefined;
  let binding: Extract<PiDurableSessionResult, { method: "create" }>["binding"] | undefined;

  function publish(frame: (typeof frames)[number], identity: PiDurableDeliveryIdentity) {
    assert.isDefined(binding);
    assert.isDefined(subscriptionId);
    const body =
      frame.body.type === "entries"
        ? {
            ...frame.body,
            entries: frame.body.entries.map((row) =>
              row.identity === undefined ? row : { ...row, identity },
            ),
          }
        : frame.body.type === "commit"
          ? {
              ...frame.body,
              receipts: frame.body.receipts.map((row) => ({
                ...row,
                deliveryId: identity.deliveryId,
              })),
            }
          : frame.body;
    for (const listener of listeners) listener({ ...frame, body, binding, subscriptionId });
  }

  function execute(command: PiDurableSessionCommand): PiDurableSessionResult {
    switch (command.method) {
      case "create":
        binding = { storageId: command.body.storageId, conversationId: 1 };
        return { method: "create", binding, nativeThreadId: `${binding.storageId}#1` };
      case "open":
        assert.deepEqual(command.body.binding, binding);
        return {
          method: "open",
          binding: command.body.binding,
          nativeThreadId: `${command.body.binding.storageId}#1`,
        };
      case "inspect":
        return {
          method: "inspect",
          inspection: { scheduling: "running", tasks: [], submissions: [], truncated: false },
        };
      case "subscribe": {
        assert.isNotEmpty([...listeners]);
        subscriptionId = command.body.subscriptionId;
        const barrier = disconnected
          ? frames.findLast((frame) => frame.body.type === "entries")
          : undefined;
        if (barrier !== undefined && receipt !== undefined) {
          for (const frame of frames) {
            if (frame.cursor.sequence > barrier.cursor.sequence) publish(frame, receipt.identity);
          }
        }
        return {
          method: "subscribe",
          status: "snapshot",
          cursor: barrier?.cursor ?? { epoch, sequence: 1 },
          committedEntry: barrier?.committedEntry ?? 0,
          view: { tools: [], compactions: [], inbox: [], truncated: false },
          graph: { tasks: [], truncated: false },
          receipts: disconnected && receipt !== undefined ? [receipt] : [],
        };
      }
      case "history": {
        const { query } = command.body;
        historyQueries.push(query);
        const entries = frames
          .flatMap((frame) => (frame.body.type === "entries" ? frame.body.entries : []))
          .filter(({ id }) => id > (query.after ?? 0) && id <= (query.through ?? 0));
        const entry = entries[0];
        return {
          method: "history",
          page: {
            rows: entry === undefined ? [] : [{ entry, context: "active" }],
            barrier: query.through ?? 0,
            ...(entry !== undefined && entries.length > 1 ? { next: entry.id } : {}),
          },
        };
      }
      case "submit": {
        assert.isDefined(
          subscriptionId,
          "the runtime must install the listener and barrier before dispatch",
        );
        assert.isNotEmpty([...listeners]);
        assert.isDefined(binding);
        const identity = command.body.input.identity;
        called.push(identity);
        if (loss === "refusal") throw new HostError({ code: "model-unavailable" });
        receipt = {
          id: 9,
          entry: 8,
          mode: "start",
          status: "placed",
          afterEntry: 0,
          deliveryId: identity.deliveryId,
          identity,
        };
        if (loss !== "connection" && loss !== "reconnect") {
          for (const frame of frames) publish(frame, identity);
        }
        if (loss === "reply" || loss === "connection") throw new HostError({ code: "timeout" });
        return { method: "submit", receipt };
      }
      case "compact": {
        assert.isDefined(command.body.maintenance);
        assert.isDefined(subscriptionId);
        called.push(command.body.maintenance.identity);
        for (const listener of listeners)
          listener({
            kind: "feed",
            subscriptionId,
            binding: command.body.binding,
            cursor: { epoch, sequence: 10 },
            committedEntry: 11,
            body: {
              type: "commit",
              receipts: [],
              children: [],
              tasks: [{ id: 12, kind: "pi.compaction", status: "completed" }],
            },
          });
        return { method: "compact", taskId: 12, afterEntry: 11 };
      }
      case "lookup-admission":
        lookedUp.push(command.body.deliveryId);
        if (loss === "connection") throw new HostError({ code: "unreachable" });
        return { method: "lookup-admission", receipt: receipt ?? null };
      case "unsubscribe":
        return { method: "unsubscribe" };
      case "release":
        return { method: "release" };
      default:
        throw new Error(`Unexpected fixture command ${command.method}`);
    }
  }
  const replacement: PiDurablePeer = {
    epoch,
    isClosed: () => false,
    closed: new Promise<void>(() => {}),
    onFeed(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    request: async (command) => execute(command) as never,
  };
  const peer: PiDurablePeer = {
    ...replacement,
    isClosed: () => disconnected,
    closed: closed.promise,
    request: async (command) => {
      if (disconnected) throw new HostError({ code: "closed" });
      return replacement.request(command);
    },
  };
  return {
    connect(expectedEpoch?: string) {
      if (expectedEpoch === undefined) return Effect.succeed(peer);
      attachments.push(expectedEpoch);
      return Effect.succeed(replacement);
    },
    disconnect() {
      disconnected = true;
      listeners.clear();
      closed.resolve();
    },
    called,
    lookedUp,
    attachments,
    historyQueries,
  };
}

const prompt = "An offline fixture prompt.";

it.effect.each([
  ["offline-text", "none"],
  ["offline-text-folded", "reply"],
  ["offline-text", "connection"],
  ["offline-text", "refusal"],
  ["offline-text", "compact"],
  ["offline-text-folded", "reconnect"],
] as const)("replays %s with %s through the outbox and ingestion", ([name, loss]) =>
  Effect.gen(function* () {
    const transcript = yield* readReplayFixtureTranscript(new URL(`${name}.jsonl`, workspace));
    const cwd = yield* checkpointWorkspace(name);

    const fixture = yield* materializeFixtureInput({
      scenario: name,
      driver: PI_DURABLE_DRIVER,
      modelSelection,
      fixtureInput: {
        steps: [
          { type: "message", text: prompt },
          ...(loss === "connection"
            ? [{ type: "queue_message" as const, text: "A queued prompt." }]
            : []),
          ...(loss === "compact" ? [{ type: "message" as const, text: "/compact" }] : []),
        ],
      },
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

    const { connect, disconnect, called, lookedUp, attachments, historyQueries } = replayPeer(
      transcript,
      loss,
    );
    const harness: OrchestratorV2ProviderReplayHarness = {
      driver: PI_DURABLE_DRIVER,
      decodeTranscript: (input) => Effect.succeed(input),
      makeProviderAdapterRegistryLayer: () =>
        ProviderAdapterRegistry.layerSingle({
          driver: PI_DURABLE_DRIVER,
          instanceId: modelSelection.instanceId,
          getCapabilities: () => Effect.succeed(makePiDurableSessionRuntime.capabilities),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          openSession: (input) =>
            makePiDurableSessionRuntime(input, {
              core: CoreAdapter,
              projection,
              instanceId: modelSelection.instanceId,
              peer: connect,
              resolveModel: () => ({ provider: "faux", modelId: "offline" }),
            }),
        }),
    };
    const scenario = {
      name: `${name}-${loss}`,
      transcript,
      commands: fixture.commands,
      runtimePolicyOverride: { cwd, runtimeMode: "full-access" as const },
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutboxV2;
      const checkpoint = (ordinal: number) =>
        orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "checkpoint.captured" &&
              event.payload.status === "ready" &&
              event.payload.appRunOrdinal === ordinal,
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
      const first = yield* checkpoint(1);
      const compacted = loss === "compact" ? yield* checkpoint(2) : undefined;
      for (const step of fixture.steps) {
        if (step.type !== "dispatch") continue;
        yield* orchestrator.dispatch(step.command);
        if (step.command.type === "message.dispatch" && step.command.text === prompt) {
          const state = yield* orchestrator.getThreadProjection(step.command.threadId);
          yield* outbox.awaitSettled(
            `effect:${step.command.commandId}:provider-turn.start:${state.runs[0]!.id}`,
          );
          if (loss === "reconnect") disconnect();
          if (compacted !== undefined) yield* Fiber.join(first);
        }
      }
      if (compacted !== undefined) yield* Fiber.join(compacted);
      else if (loss === "none" || loss === "reply" || loss === "reconnect")
        yield* Fiber.join(first);
      const result = yield* orchestrator.getThreadProjection(fixture.projectionThreadIds[0]!);
      assert.lengthOf(called, loss === "compact" ? 2 : 1);
      assert.include(called[0]!.deliveryId, "provider-turn.start");
      if (loss === "connection") {
        assert.deepEqual(
          result.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.isEmpty(result.providerTurns);
        assert.deepEqual(lookedUp, [called[0]!.deliveryId]);
        return;
      }
      if (loss === "refusal") {
        assert.deepEqual(
          result.runs.map((run) => run.status),
          ["failed"],
        );
        assert.isEmpty(lookedUp);
        return;
      }
      assert.deepEqual(
        result.runs.map((run) => run.status),
        loss === "compact" ? ["completed", "completed"] : ["completed"],
      );
      assert.deepEqual(
        result.messages.map((message) => message.text),
        loss === "compact"
          ? [prompt, "A committed offline answer.", "/compact"]
          : [prompt, "A committed offline answer."],
      );
      if (loss === "compact") {
        assert.isTrue(
          result.turnItems.some(
            (item) =>
              item.type === "compaction" &&
              item.status === "completed" &&
              item.summary === undefined,
          ),
        );
      }
      assert.lengthOf(result.providerTurns, loss === "compact" ? 2 : 1);
      assert.equal(result.providerTurns[0]!.status, "completed");
      if (loss === "reconnect") {
        assert.deepEqual(attachments, [epoch]);
        assert.deepEqual(historyQueries, [
          { order: "ascending", after: 0, through: 11 },
          { order: "ascending", after: 8, through: 11 },
        ]);
        assert.include(result.providerTurns[0]!.turnTokenUsage, {
          inputTokens: 8,
          outputTokens: 7,
        });
      }
      assert.isTrue(
        result.checkpoints.some(
          (checkpoint) => checkpoint.appRunOrdinal === 1 && checkpoint.status === "ready",
        ),
      );
      assert.deepEqual(lookedUp, loss === "reply" ? [called[0]!.deliveryId] : []);
    }).pipe(
      Effect.provide(layerProviderReplay(scenario, harness)),
      provideDeterministicTestRuntime,
    );
  }).pipe(Effect.scoped),
);
