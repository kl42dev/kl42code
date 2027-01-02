import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type SpineEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OutboundWebhooks from "../outboundWebhooks/OutboundWebhookService.ts";
import * as ThreadEventWatches from "../threadPings/ThreadEventSubscriptionReactor.ts";
import * as ThreadPings from "../threadPings/ThreadPingService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Spine from "./OrchestrationEventSpine.ts";

const at = (second: number) =>
  DateTime.add(DateTime.makeUnsafe("2027-01-02T12:00:00.000Z"), { seconds: second });
const threadId = ThreadId.make("thread:spine");
const provider = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: provider, model: "gpt-6.1" };

const database = SqlitePersistence.layerMemory;
const eventStore = OrchestrationEventStore.layer.pipe(Layer.provideMerge(database));
const stores = Layer.mergeAll(
  ProjectionStore.layer,
  EventStore.layerFromOrchestrationEventStore,
).pipe(Layer.provideMerge(eventStore));
const layerStores = EventSink.layer.pipe(
  Layer.provideMerge(stores),
  Layer.provideMerge(NodeCrypto.layer),
);

interface Sent {
  readonly event: SpineEvent;
  readonly isSubagent: boolean;
  readonly snippet: string | undefined;
}

const layerSpine = (
  sent: Array<Sent>,
  orchestrator: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
  webhooks: Partial<OutboundWebhooks.OutboundWebhookService["Service"]> = {},
  pings: Partial<ThreadPings.ThreadPingService["Service"]> = {},
  watches: Partial<ThreadEventWatches.ThreadEventSubscriptionReactor["Service"]> = {},
) =>
  Spine.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          delegatedTaskResultPending: () => Effect.succeed(false),
          restartContinuationPending: () => Effect.succeed(false),
          ...orchestrator,
        }),
        Layer.mock(OutboundWebhooks.OutboundWebhookService)({
          enqueue: ({ event, isSubagent, snippet }) =>
            Effect.map(snippet, (text) => {
              sent.push({ event, isSubagent, snippet: text });
            }),
          wake: Effect.void,
          removeOrphanedSecrets: Effect.void,
          ...webhooks,
        }),
        Layer.mock(ThreadPings.ThreadPingService)({
          announce: () => Effect.void,
          runEnded: () => Effect.void,
          nextWakePause: Effect.never,
          ...pings,
        }),
        Layer.mock(ThreadEventWatches.ThreadEventSubscriptionReactor)({
          match: () => Effect.succeed([]),
          endForTarget: () => Effect.void,
          ...watches,
        }),
        ServerSettings.layerTest(),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:spine")),
        }),
      ),
    ),
  );

/** One server life: the spine runs until the effect ends. Every life shares the database. */
const withSpine = <A, E, R>(
  sent: Array<Sent>,
  use: Effect.Effect<A, E, R>,
  ...services: Parameters<typeof layerSpine> extends [unknown, ...infer Rest] ? Rest : never
) =>
  Effect.gen(function* () {
    const spine = yield* Spine.OrchestrationEventSpine;
    yield* spine.start();
    yield* spine.drain;
    return yield* use;
  }).pipe(Effect.provide(layerSpine(sent, ...services)), Effect.scoped);

const drain = Effect.flatMap(Spine.OrchestrationEventSpine, (spine) => spine.drain);

let eventNumber = 0;
type Unstamped = OrchestrationV2DomainEvent extends infer E
  ? E extends OrchestrationV2DomainEvent
    ? Omit<E, "id" | "threadId" | "occurredAt"> & { readonly occurredAt?: DateTime.Utc }
    : never
  : never;
const write = Effect.fn("writeEvent")(function* (...events: ReadonlyArray<Unstamped>) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: events.map(
      (event) =>
        ({
          occurredAt: at(0),
          ...event,
          id: EventId.make(`event:spine:${eventNumber++}`),
          threadId,
        }) as OrchestrationV2DomainEvent,
    ),
  });
});

const thread = (patch: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make("project:spine"),
  title: "Spine",
  providerInstanceId: provider,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: at(0),
  updatedAt: at(0),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...patch,
});

const run = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  patch: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make(`run:${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: provider,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${ordinal}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  queuePosition: status === "queued" ? 1 : null,
  requestedAt: at(ordinal * 10),
  startedAt: status === "queued" ? null : at(ordinal * 10 + 1),
  completedAt: ["queued", "running", "waiting"].includes(status) ? null : at(ordinal * 10 + 5),
  checkpointId: null,
  contextHandoffId: null,
  ...patch,
});

const message = (
  ordinal: number,
  patch: Partial<OrchestrationV2ConversationMessage> = {},
): Unstamped => ({
  type: "message.updated",
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: MessageId.make(`message:${ordinal}`),
    threadId,
    runId: RunId.make(`run:${ordinal}`),
    nodeId: null,
    role: "user",
    text: "Go",
    attachments: [],
    streaming: false,
    createdAt: at(ordinal * 10),
    updatedAt: at(ordinal * 10),
    ...patch,
  },
});

const created = (ordinal: number, status: OrchestrationV2Run["status"] = "running"): Unstamped => ({
  type: "run.created",
  payload: run(ordinal, status),
});
const updated = (
  ordinal: number,
  status: OrchestrationV2Run["status"],
  patch: Partial<OrchestrationV2Run> = {},
): Unstamped => ({ type: "run.updated", payload: run(ordinal, status, patch) });

const names = (sent: ReadonlyArray<Sent>) =>
  sent.map(({ event }) => `${event.event} ${event.runId ?? event.requestId}`);

const seed = write({ type: "thread.created", payload: thread() }, message(1), created(1));

describe("OrchestrationEventSpine", () => {
  it.effect("sends what was committed while it was stopped, once, and no history", () => {
    const sent: Array<Sent> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* write(updated(1, "completed"));
      yield* withSpine(sent, Effect.void);
      assert.deepStrictEqual(names(sent), []);

      yield* write(message(2), created(2), updated(2, "completed"));
      yield* withSpine(sent, Effect.void);
      assert.deepStrictEqual(names(sent), ["run.completed run:2", "thread.idle run:2"]);

      // The run's checkpoint arrives later and updates the ended run again.
      yield* withSpine(sent, Effect.andThen(write(updated(2, "completed")), drain));
      yield* withSpine(sent, Effect.void);
      assert.equal(sent.length, 2);
      assert.match(sent[0]!.event.eventId, /^evt_[\w-]{22}$/);
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("sends an event again when storing it failed, without moving past it", () => {
    const sent: Array<Sent> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* withSpine(sent, Effect.void);
      yield* write(updated(1, "failed"));
      const attempted = yield* Deferred.make<void>();
      yield* Effect.flatMap(Spine.OrchestrationEventSpine, (spine) => spine.start()).pipe(
        Effect.andThen(Deferred.await(attempted)),
        Effect.provide(
          layerSpine(
            sent,
            {},
            {
              enqueue: () =>
                Deferred.succeed(attempted, undefined).pipe(
                  Effect.andThen(Effect.die("disk full")),
                ),
            },
          ),
        ),
        Effect.scoped,
      );
      yield* withSpine(sent, Effect.void);
      assert.deepStrictEqual(names(sent), ["run.failed run:1", "thread.idle run:1"]);
    }).pipe(Effect.provide(layerStores));
  });

  const unstarted = { startedAt: null };
  it.effect.each([
    ["completed", {}, ["run.completed run:1", "thread.idle run:1"]],
    ["failed", {}, ["run.failed run:1", "thread.idle run:1"]],
    ["interrupted", {}, ["run.stopped run:1", "thread.idle run:1"]],
    ["cancelled", {}, ["run.stopped run:1", "thread.idle run:1"]],
    ["cancelled", unstarted, []],
    ["rolled_back", {}, []],
    ["waiting", {}, []],
  ] as const)("a run that becomes %s %o sends %o", ([status, patch, expected]) => {
    const sent: Array<Sent> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* withSpine(sent, Effect.andThen(write(updated(1, status, patch)), drain));
      assert.deepStrictEqual(names(sent), [...expected]);
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("says what started the run", () => {
    const sent: Array<Sent> = [];
    const task = ScheduledTaskId.make("task");
    const fired = (key: string) => ({
      id: MessageId.make(`scheduled-task-message:task:${key}`),
      scheduledTaskId: task,
      createdBy: "agent" as const,
    });
    const starts: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>> = [
      {},
      { createdBy: "agent" as const },
      fired("1767355200000:scheduled"),
      fired("webhook:delivery-1"),
      { id: MessageId.make("message:thread-ping:auto:dig_1"), createdBy: "agent" as const },
      { id: MessageId.make("message:thread-ping:ask:dig_2"), createdBy: "agent" as const },
    ];
    // Only a wake for pings no person or agent wrote may not feed a lasting watch again.
    const automatic: Array<boolean> = [];
    const ended: Array<ThreadId> = [];
    return Effect.gen(function* () {
      yield* write({ type: "thread.created", payload: thread() });
      yield* withSpine(
        sent,
        Effect.forEach(starts, (patch, index) => {
          const userMessageId = patch.id ?? MessageId.make(`message:${index + 1}`);
          return write(
            message(index + 1, patch),
            { type: "run.created", payload: run(index + 1, "running", { userMessageId }) },
            updated(index + 1, "completed", { userMessageId }),
          ).pipe(Effect.andThen(drain));
        }),
        {},
        {},
        { runEnded: (id) => Effect.sync(() => void ended.push(id)) },
        {
          match: (input) =>
            Effect.sync(() => {
              if (input.event.event === "run.completed") automatic.push(input.automatic);
              return [];
            }),
        },
      );
      assert.deepStrictEqual(automatic, [false, false, false, false, true, false]);
      assert.equal(ended.length, starts.length);
      assert.deepStrictEqual(
        sent
          .filter(({ event }) => event.event === "run.completed")
          .map(({ event }) => event.trigger),
        ["user", "agent", "schedule", "webhook", "ping", "ping"],
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("is idle only after the last queued message, and not for a held one", () => {
    const sent: Array<Sent> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* write(message(2), created(2, "queued"));
      yield* withSpine(
        sent,
        Effect.gen(function* () {
          yield* write(updated(1, "completed"));
          yield* drain;
          assert.deepStrictEqual(names(sent), ["run.completed run:1"]);
          yield* write(updated(2, "running"), message(3), {
            type: "run.created",
            payload: run(3, "queued", { queueHeld: true }),
          });
          yield* write(updated(2, "completed"));
          yield* drain;
          assert.deepStrictEqual(names(sent).slice(1), [
            "run.completed run:2",
            "thread.idle run:2",
          ]);
        }),
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("is idle only after delegated work reports", () => {
    const sent: Array<Sent> = [];
    let pending = true;
    return Effect.gen(function* () {
      yield* seed;
      yield* withSpine(
        sent,
        Effect.gen(function* () {
          yield* write(updated(1, "completed"));
          yield* drain;
          assert.deepStrictEqual(names(sent), ["run.completed run:1"]);
          pending = false;
          yield* write({
            type: "subagent.updated",
            payload: {
              id: NodeId.make("node:task"),
              threadId,
              runId: RunId.make("run:1"),
              parentNodeId: NodeId.make("node:1"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: provider,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Check it",
              title: null,
              model: null,
              status: "completed",
              result: null,
              startedAt: at(12),
              completedAt: at(30),
              updatedAt: at(30),
            },
          });
          yield* drain;
          assert.deepStrictEqual(names(sent).slice(1), ["thread.idle run:1"]);
        }),
        { delegatedTaskResultPending: () => Effect.sync(() => pending) },
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("waits for the decision to continue a run that a restart cut off", () => {
    const sent: Array<Sent> = [];
    return Effect.gen(function* () {
      yield* seed;
      const declined = yield* Deferred.make<void>();
      const queued = yield* Queue.unbounded<string>();
      yield* withSpine(
        sent,
        Effect.gen(function* () {
          yield* write(updated(1, "interrupted"));
          yield* drain;
          assert.deepStrictEqual(names(sent), ["run.stopped run:1"]);
          assert.equal(yield* Queue.take(queued), "run.stopped");
          yield* Deferred.succeed(declined, undefined);
          assert.equal(yield* Queue.take(queued), "thread.idle");
        }),
        {
          restartContinuationPending: () => Effect.map(Deferred.isDone(declined), (done) => !done),
          awaitRestartContinuation: () => Deferred.await(declined),
        },
        {
          enqueue: (input) =>
            Effect.sync(() =>
              sent.push({ event: input.event, isSubagent: false, snippet: undefined }),
            ).pipe(Effect.andThen(Queue.offer(queued, input.event.event)), Effect.asVoid),
        },
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("is not idle while a usage limit resumes the thread by itself", () => {
    const sent: Array<Sent> = [];
    const recovery = (autoResume: boolean) =>
      thread({
        limitRecovery: {
          runId: RunId.make("run:1"),
          resetAt: "2027-01-02T17:00:00.000Z",
          autoResume,
        },
      } as never);
    return Effect.gen(function* () {
      yield* seed;
      yield* write({ type: "thread.metadata-updated", payload: recovery(true) });
      yield* withSpine(
        sent,
        Effect.gen(function* () {
          yield* write(updated(1, "failed"));
          yield* drain;
          assert.deepStrictEqual(names(sent), ["run.failed run:1"]);
          yield* write({ type: "thread.metadata-updated", payload: recovery(false) });
          yield* drain;
          assert.deepStrictEqual(names(sent).slice(1), ["thread.idle run:1"]);
        }),
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("reports overlapping requests as one wait", () => {
    const sent: Array<Sent> = [];
    const request = (
      id: string,
      second: number,
      status: OrchestrationV2RuntimeRequest["status"],
      kind: OrchestrationV2RuntimeRequest["kind"] = "command",
    ): Unstamped => ({
      type: "runtime-request.updated",
      runId: RunId.make("run:1"),
      payload: {
        id: RuntimeRequestId.make(id),
        nodeId: NodeId.make("node:1"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status,
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:1"),
        },
        createdAt: at(second),
        resolvedAt: status === "pending" ? null : at(second + 50),
      },
    });
    return Effect.gen(function* () {
      yield* seed;
      yield* withSpine(
        sent,
        Effect.gen(function* () {
          for (const event of [
            request("login", 11, "pending", "auth_refresh"),
            request("login", 11, "resolved", "auth_refresh"),
            request("a", 12, "pending", "user_input"),
            request("b", 13, "pending"),
            request("a", 12, "resolved", "user_input"),
            request("b", 13, "resolved"),
          ]) {
            yield* write(event);
            yield* drain;
          }
          assert.deepStrictEqual(
            sent.map(({ event }) => `${event.event} ${event.requestId} ${event.requestKind}`),
            ["thread.needs_input a question", "thread.input_resolved b approval"],
          );
          // Not idle while someone still has to answer; dismissing it starts nothing.
          yield* write(request("c", 14, "pending"), updated(1, "completed"));
          yield* drain;
          assert.notInclude(names(sent), "thread.idle run:1");
          yield* write(request("c", 14, "cancelled"));
          yield* drain;
          assert.equal(names(sent).at(-1), "thread.idle run:1");
          // Simultaneous approvals created and cancelled at the same timestamp stay one wait.
          const beforeSameMs = sent.length;
          for (const event of [
            request("d", 15, "pending"),
            request("e", 15, "pending"),
            request("d", 15, "cancelled"),
            request("e", 15, "cancelled"),
          ]) {
            yield* write(event);
            yield* drain;
          }
          assert.deepStrictEqual(
            sent
              .slice(beforeSameMs)
              .filter(({ event }) => event.event !== "thread.idle")
              .map(({ event }) => `${event.event} ${event.requestId}`),
            ["thread.needs_input d", "thread.input_resolved e"],
          );
        }),
      );
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("offers the last reply, with secrets removed before it is cut", () => {
    const sent: Array<Sent> = [];
    const secret = `sk-ant-api03-${"a".repeat(80)}`;
    const reply = `${"x".repeat(470)} ${secret} end`;
    const messageId = MessageId.make("message:reply");
    return Effect.gen(function* () {
      yield* seed;
      yield* write(message(1, { id: messageId, role: "assistant", text: reply }), {
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("item:reply"),
          threadId,
          runId: RunId.make("run:1"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: at(11),
          completedAt: at(12),
          updatedAt: at(12),
          type: "assistant_message",
          messageId,
          text: reply,
          streaming: false,
        },
      });
      yield* withSpine(sent, Effect.andThen(write(updated(1, "completed")), drain));
      const snippet = sent[0]?.snippet ?? "";
      assert.isTrue(snippet.startsWith("x".repeat(470)));
      assert.isAtMost(snippet.length, 500);
      assert.notInclude(snippet, "sk-ant");
    }).pipe(Effect.provide(layerStores));
  });

  it.effect("pauses a thread's webhooks while it is archived, then sends it its pings", () => {
    const calls: Array<boolean> = [];
    const flushed: Array<string> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* withSpine(
        [],
        Effect.gen(function* () {
          yield* write({ type: "thread.archived", payload: thread({ archivedAt: at(20) }) });
          yield* write({ type: "thread.unarchived", payload: thread() });
          yield* drain;
          assert.deepStrictEqual(calls, [true, false]);
          // Once, for the unarchive: an archived thread takes no wake.
          assert.deepStrictEqual(flushed, [threadId]);
        }),
        {},
        { setThreadArchived: (_, archived) => Effect.sync(() => void calls.push(archived)) },
        { runEnded: (id) => Effect.sync(() => void flushed.push(id)) },
      );
    }).pipe(Effect.provide(layerStores));
  });
});
