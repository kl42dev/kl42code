import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

/** A provider whose turns run until the test ends them, recording what each turn started with. */
const withModeProvider = <A, E, R>(
  name: string,
  capabilities: OrchestrationV2ProviderCapabilities,
  body: (provider: {
    readonly cwd: string;
    readonly started: ReadonlyArray<ProviderAdapter.ProviderAdapterV2TurnInput>;
    readonly steerCalls: () => number;
    readonly createThread: (
      threadId: ThreadId,
    ) => Effect.Effect<unknown, Orchestrator.OrchestratorV2Error>;
    readonly completeLatestTurn: (threadId: ThreadId) => Effect.Effect<void, never, Scope.Scope>;
    readonly watch: (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) => Effect.Effect<Fiber.Fiber<void, Orchestrator.OrchestratorV2Error>, never, Scope.Scope>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(name);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
      let steerCalls = 0;
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const providerThreadFor = (threadId: ThreadId) => ({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadId}`,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            });
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) => Effect.succeed(providerThreadFor(threadId)),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () =>
                Effect.sync(() => {
                  steerCalls += 1;
                }),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              // A side chat forks natively; its turns run like any other thread's.
              forkThread: ({ targetThreadId }) => Effect.succeed(providerThreadFor(targetThreadId)),
            };
          }),
      };
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const running = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        // Ends the thread's newest turn as the provider would, then starts the next queued one.
        const completeLatestTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const turnInput = started.findLast((turn) => turn.threadId === threadId)!;
            const settled = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === turnInput.runId &&
                event.payload.status === "waiting",
            );
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const turn = projection.providerTurns.find(
              (candidate) => candidate.runAttemptId === turnInput.attemptId,
            )!;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: turnInput.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(settled);
            const next = yield* running();
            yield* worker.drain();
            yield* orchestrator.resumeQueuedRuns;
            yield* worker.drain();
            const projectionAfter = yield* orchestrator.getThreadProjection(threadId);
            if (
              projectionAfter.runs.some(
                (run) => run.status === "starting" || run.status === "running",
              )
            )
              yield* Fiber.join(next);
            else yield* Fiber.interrupt(next);
          }).pipe(Effect.orDie);
        const createThread = (threadId: ThreadId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: "Interaction modes",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
        return yield* body({
          cwd,
          started,
          steerCalls: () => steerCalls,
          createThread,
          completeLatestTurn,
          watch,
        });
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }),
  );

const send = (
  threadId: ThreadId,
  id: string,
  interactionMode: "default" | "plan",
  dispatchMode: Extract<
    Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
    { readonly type: "message.dispatch" }
  >["dispatchMode"],
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text: id,
      attachments: [],
      interactionMode,
      dispatchMode,
      createdBy: "user",
      creationSource: "web",
    }),
  );

it.effect.each([{ legacyRun: false }, { legacyRun: true }])(
  "starts each message in its own Build/Plan mode and never steers across modes (run from before per-run modes: $legacyRun)",
  ({ legacyRun }) =>
    withModeProvider(
      `interaction-mode-turns-${legacyRun}`,
      CodexProviderCapabilitiesV2,
      (provider) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:interaction-mode-turns");
          yield* provider.createThread(threadId);
          const firstRunning = yield* provider.watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* send(threadId, "build", "default", { type: "start_immediately" });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);
          const first = provider.started[0]!;
          assert.equal(first.runtimePolicy.interactionMode, "default");
          if (legacyRun) {
            // Runs recorded before per-run modes have none; they ran in the thread's mode.
            const { runs } = yield* orchestrator.getThreadProjection(threadId);
            const { interactionMode: _interactionMode, ...run } = runs[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("event:legacy-run"),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: yield* DateTime.now,
                  payload: run,
                },
              ],
            });
          }

          // A steer that switches to Plan waits for its own turn instead of joining the Build one.
          yield* send(threadId, "plan-steer", "plan", {
            type: "steer_active",
            targetRunId: first.runId,
          });
          // The thread is now in Plan, but the running turn is still Build: a second steer waits too.
          yield* send(threadId, "plan-steer-again", "plan", {
            type: "steer_active",
            targetRunId: first.runId,
          });
          // A later Build message must not change the queued Plan messages' mode.
          yield* send(threadId, "build-queued", "default", { type: "queue_after_active" });
          yield* worker.drain();
          const queued = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            queued.runs.map((run) => [run.status, run.interactionMode]),
            [
              ["running", "default"],
              ["queued", "plan"],
              ["queued", "plan"],
              ["queued", "default"],
            ],
          );
          assert.equal(queued.thread.interactionMode, "default");

          yield* provider.completeLatestTurn(threadId);
          assert.lengthOf(provider.started, 2);
          assert.equal(
            provider.started[1]?.message.messageId,
            MessageId.make("message:plan-steer"),
          );
          assert.equal(provider.started[1]?.runtimePolicy.interactionMode, "plan");

          yield* provider.completeLatestTurn(threadId);
          assert.equal(
            provider.started[2]?.message.messageId,
            MessageId.make("message:plan-steer-again"),
          );
          assert.equal(provider.started[2]?.runtimePolicy.interactionMode, "plan");

          yield* provider.completeLatestTurn(threadId);
          assert.lengthOf(provider.started, 4);
          assert.equal(
            provider.started[3]?.message.messageId,
            MessageId.make("message:build-queued"),
          );
          assert.equal(provider.started[3]?.runtimePolicy.interactionMode, "default");
          assert.equal(provider.steerCalls(), 0);
        }),
    ),
);

it.effect("starts a side chat's first message in its own mode when Build is queued behind it", () =>
  withModeProvider("interaction-mode-side-chat", CodexProviderCapabilitiesV2, (provider) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentId = ThreadId.make("thread:interaction-mode-parent");
      const sideChatId = ThreadId.make("thread:interaction-mode-side-chat");
      yield* provider.createThread(parentId);
      const parentRunning = yield* provider.watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* send(parentId, "parent", "default", { type: "start_immediately" });
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      yield* provider.completeLatestTurn(parentId);
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:side-chat"),
        sourceThreadId: parentId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      // The Build message lands before the Plan turn starts; the Plan turn keeps its mode.
      const sideChatRunning = yield* provider.watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* send(sideChatId, "side-plan", "plan", { type: "start_immediately" });
      yield* send(sideChatId, "side-build", "default", { type: "queue_after_active" });
      yield* worker.drain();
      yield* Fiber.join(sideChatRunning);

      const sideTurns = provider.started.filter((turn) => turn.threadId === sideChatId);
      assert.equal(sideTurns[0]?.message.messageId, MessageId.make("message:side-plan"));
      assert.equal(sideTurns[0]?.runtimePolicy.interactionMode, "plan");
      const projection = yield* orchestrator.getThreadProjection(sideChatId);
      assert.deepEqual(
        projection.runs.map((run) => run.interactionMode),
        ["plan", "default"],
      );
    }),
  ),
);

/** Starts a Build turn and queues a Plan message behind it, so the thread reads Plan. */
const buildRunningWithPlanQueued = (
  threadId: ThreadId,
  provider: Parameters<Parameters<typeof withModeProvider>[2]>[0],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* provider.createThread(threadId);
    const running = yield* provider.watch(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    );
    yield* send(threadId, "build", "default", { type: "start_immediately" });
    yield* worker.drain();
    yield* Fiber.join(running);
    yield* send(threadId, "plan-queued", "plan", { type: "queue_after_active" });
    yield* worker.drain();
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(projection.thread.interactionMode, "plan");
    return {
      buildRun: projection.runs.find((run) => run.status === "running")!,
      planRun: projection.runs.find((run) => run.status === "queued")!,
    };
  });

it.effect("refuses to promote a queued Plan message into a running Build turn", () =>
  withModeProvider("interaction-mode-promote", CodexProviderCapabilitiesV2, (provider) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:interaction-mode-promote");
      const { buildRun, planRun } = yield* buildRunningWithPlanQueued(threadId, provider);

      const promoted = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("command:promote"),
          threadId,
          queuedRunId: planRun.id,
          targetRunId: buildRun.id,
        })
        .pipe(Effect.flip);
      assert.include(String(promoted.cause), "Plan mode");

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.runs.map((run) => [run.id, run.status, run.interactionMode]),
        [
          [buildRun.id, "running", "default"],
          [planRun.id, "queued", "plan"],
        ],
      );
      assert.equal(provider.steerCalls(), 0);
    }),
  ),
);

it.effect.each([{ steering: true }, { steering: false }])(
  "a delegated-task question follows the running Build turn, not the queued Plan (provider steers: $steering)",
  ({ steering }) =>
    withModeProvider(
      `interaction-mode-notification-${steering}`,
      {
        ...CodexProviderCapabilitiesV2,
        turns: { ...CodexProviderCapabilitiesV2.turns, supportsActiveSteering: steering },
      },
      (provider) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:interaction-mode-notification");
          const { buildRun, planRun } = yield* buildRunningWithPlanQueued(threadId, provider);
          const messageId = MessageId.make("message:delegated-question");

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:delegated-question"),
            threadId,
            messageId,
            text: "The delegated task has a question",
            attachments: [],
            notification: {
              source: { kind: "delegated_task", taskIds: [NodeId.make("task:question")] },
              outcome: "updated",
              summary: "Delegated task has a question",
            },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const message = projection.messages.find((candidate) => candidate.id === messageId);
          if (steering) {
            // It joins the Build turn it is about; the queued Plan message keeps its own turn.
            assert.equal(message?.runId, buildRun.id);
            assert.equal(provider.steerCalls(), 1);
          } else {
            const run = projection.runs.find((candidate) => candidate.id === message?.runId);
            assert.equal(run?.status, "queued");
            assert.equal(run?.interactionMode, "default");
          }
          assert.equal(
            projection.runs.find((run) => run.id === planRun.id)?.interactionMode,
            "plan",
          );
          assert.equal(projection.thread.interactionMode, "plan");
        }),
    ),
);
