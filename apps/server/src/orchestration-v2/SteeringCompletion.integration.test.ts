import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { vi } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ChatAttachmentId,
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
  CommandId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  EventId,
  NodeId,
  OrchestrationV2RpcSchemas,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeExactTurnCapture, makeExactWorkAdapter } from "./testkit/ThreadTasksFixtures.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { ThreadTasksService } from "./ThreadTasksService.ts";
import * as ThreadTaskStopService from "./ThreadTaskStopService.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";
import { layerThreadTaskStopRuntime } from "./runtimeLayer.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { layerThreadTasksForRoutes } from "../server.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      [false, "after image format refusal", "image_attachment_unsupported_format"],
      [false, "during image mode refusal", "image_attachment_unsupported_mode"],
      [false, "after external server refusal", "image_attachment_external_server"],
      [false, "retrying image allowance", "image_attachment_budget_exhausted"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing, imageRefusal]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    imageRefusal,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("settles $label $timing", ({ mailbox, question, timing, imageRefusal }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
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
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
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
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                if (imageRefusal !== undefined) {
                  if (imageRefusal === "image_attachment_budget_exhausted" && steerCalls > 1)
                    return;
                  if (timing === "during image mode refusal") {
                    yield* Deferred.succeed(steerEntered, undefined);
                    yield* Deferred.await(rejectSteer);
                  }
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    cause: new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      reason: imageRefusal,
                      detail: "private diagnostic detail",
                    }),
                  });
                }
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("mailbox:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("mailbox:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const steerStatus = outbox
        .listByCommandId(CommandId.make("steer"))
        .pipe(
          Effect.map(
            (effects) =>
              effects.find((effect) => effect.request.type === "provider-turn.steer")?.status,
          ),
        );
      const assertImageWarning = (
        projection: OrchestrationV2ThreadProjection,
        reason: NonNullable<typeof imageRefusal>,
      ) => {
        const warnings = projection.visibleTurnItems.flatMap(({ item }) =>
          item.type === "system_notice" && item.level === "warning" ? [item.message] : [],
        );
        assert.deepEqual(warnings, [ProviderAdapter.imageAttachmentFailureMessage(reason)]);
      };
      if (imageRefusal !== undefined && timing !== "during image mode refusal") {
        yield* worker.drain();
        const rejected = yield* orchestrator.getThreadProjection(threadId);
        assertImageWarning(rejected, imageRefusal);
        assert.equal(rejected.runs[0]?.status, "running");
        assert.lengthOf(
          rejected.messages.find((message) => message.id === messageId)?.attachments ?? [],
          1,
        );
        if (imageRefusal === "image_attachment_budget_exhausted") {
          assert.equal(yield* steerStatus, "pending");
          yield* TestClock.adjust("100 millis");
          yield* worker.drain();
          assert.equal(steerCalls, 2, "existing outbox retry still applies");
          assert.equal(yield* steerStatus, "succeeded");
          assertImageWarning(yield* orchestrator.getThreadProjection(threadId), imageRefusal);
          return;
        }
      }
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" || timing === "during image mode refusal"
          ? yield* worker.runOnce().pipe(Effect.forkScoped)
          : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "waiting",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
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
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (imageRefusal !== undefined) {
        yield* TestClock.adjust("100 millis");
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        const rejected = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(rejected.runs, 1, "a permanent refusal must not start a follow-up run");
        assert.equal(steerCalls, 1);
        assert.equal(yield* steerStatus, "succeeded");
        assertImageWarning(rejected, imageRefusal);
        return;
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  scenario:
    | string
    | {
        readonly name: string;
        readonly interactionMode?: ProviderInteractionMode;
        readonly exactWork?: NonNullable<
          ProviderAdapter.ProviderAdapterV2SessionRuntime["exactWork"]
        >;
        readonly runtime?: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2];
      },
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [],
) {
  const options = typeof scenario === "string" ? { name: scenario } : scenario;
  const { name } = options;
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const opened: ProviderAdapter.ProviderAdapterV2OpenSessionInput[] = [];
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        opened.push(input);
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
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
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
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
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ...(options.exactWork === undefined ? {} : { exactWork: options.exactWork }),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false, ...options.runtime },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: options.interactionMode ?? "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return {
    cwd,
    events,
    opened,
    started,
    steered,
    steeredSelections,
    interrupted,
    layer,
    startFirstTurn,
  };
});

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
  { notice: "background command", goal: "active", steers: false, replaceSession: true },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { opened, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:goal-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              },
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const notification =
          notice === "delegated task question"
            ? {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [NodeId.make("task:question")],
                  childThreadId: ThreadId.make("thread:question-child"),
                },
                outcome: "updated" as const,
                summary: "summary" in row ? row.summary : "Delegated task has a question",
              }
            : {
                source: { kind: "command" as const },
                outcome: "completed" as const,
                summary: "Background command finished",
              };
        const command = {
          commandId: CommandId.make("notice-wake"),
          threadId,
          messageId,
          text: `${notification.summary}\nexit 0: built 12 files`,
          notification,
          creationSource: "server" as const,
        };
        if ("replaceSession" in row) {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const original = opened[0]!;
          const generation = original.continuationGeneration;
          assert.isDefined(generation);
          const providerThread = started[0]!.providerThread;
          const get = sessions.get;
          using _replace = vi
            .spyOn(sessions, "get")
            .mockImplementationOnce((id, expected) =>
              sessions
                .close(id)
                .pipe(Effect.andThen(sessions.open(original)), Effect.andThen(get(id, expected))),
            );
          yield* orchestrator.dispatch({
            ...command,
            type: "provider-continuation.dispatch",
            driver: providerThread.driver,
            providerThreadId: providerThread.id,
            nativeThreadId: providerThread.nativeThreadRef!.nativeId,
            providerSession: { id: original.providerSessionId, generation },
            modelSelection: runSelection,
          });
          assert.lengthOf(opened, 2);
          assert.notEqual(opened[1]!.continuationGeneration, generation);
        } else {
          yield* orchestrator.dispatch({
            ...command,
            type: "message.dispatch",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
          });
        }
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, steers ? [command.text] : []);
        assert.lengthOf(started, 1);
        const message = after.messages.find((candidate) => candidate.id === messageId);
        if ("replaceSession" in row) {
          assert.notEqual(message?.runId, started[0]!.runId);
        } else {
          assert.equal(
            after.runs.some((run) => run.status === "queued"),
            !steers,
          );
          assert.deepEqual(message?.notification, notification);
          if (steers) assert.equal(message?.runId, started[0]?.runId);
        }
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("sends a selected held message once and preserves the remaining queue order", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("send-held-message");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* Effect.forEach(["queued-first", "selected", "queued-last"], (text) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(text),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const before = yield* orchestrator.getThreadProjection(threadId);
      const selected = before.runs.find(
        (run) => run.userMessageId === MessageId.make("message:selected"),
      )!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      // Restart recovery cancels the active run and holds every queued message.
      yield* sink.write({
        events: [
          ...before.runs.map((run) => ({
            id: EventId.make(`restart:${run.id}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              run.status === "queued"
                ? { ...run, queueHeld: true }
                : { ...run, status: "cancelled" as const, completedAt: now },
          })),
          ...before.providerTurns.map((turn) => ({
            id: EventId.make(`restart:${turn.id}`),
            type: "provider-turn.updated" as const,
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "cancelled" as const, completedAt: now },
          })),
        ],
      });
      const command = {
        type: "queued-run.start" as const,
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: selected.id,
      };
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      yield* orchestrator.dispatch(command);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === selected.id)?.status, "running");
      assert.deepEqual(
        started.map((input) => input.message.text),
        ["first", "selected"],
      );
      assert.equal(started[1]?.runId, selected.id);
      assert.equal(started[1]?.message.messageId, selected.userMessageId);
      assert.deepEqual(started[1]?.modelSelection, runSelection);
      assert.deepEqual(steered, []);
      assert.lengthOf(
        after.messages.filter((message) => message.id === selected.userMessageId),
        1,
      );
      assert.deepEqual(
        after.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:queued-first"), MessageId.make("message:queued-last")],
      );
      assert.isFalse(after.runs.some((run) => run.status === "queued" && run.queueHeld));
      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("send-selected-again"),
        })
        .pipe(Effect.flip);
      assert.equal(duplicate._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(
  (["preparing", "starting", "running"] as const).flatMap((status) =>
    [false, true].map((direct) => ({ status, direct })),
  ),
)("delivers a deferred steer for a $status run (direct: $direct)", ({ status, direct }) =>
  Effect.gen(function* () {
    const restarting = status === "starting" && !direct;
    const { started, steered, layer, startFirstTurn, events } = yield* nextTurnSelectionHarness(
      `deferred-steer-${status}-${direct}`,
      restarting,
      !restarting,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const turn = before.providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("setup-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status },
          },
          {
            id: EventId.make("setup-turn"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...turn, status: "pending" },
          },
        ],
      });
      if (status === "preparing" && !direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("edited-steer"),
          threadId,
          messageId: MessageId.make("message:edited-steer"),
          text: "edit this steer",
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const edited = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:edited-steer"),
        )!;
        assert.equal(edited.steerWhenReadyRunId, run.id);
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit-steer-to-compact"),
          threadId,
          runId: edited.id,
          text: "/compact",
        });
        const compact = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === edited.id,
        )!;
        assert.isUndefined(compact.steerWhenReadyRunId);
        assert.equal(compact.queuePosition, edited.queuePosition);
      }
      if (direct) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("earlier-queue"),
          threadId,
          messageId: MessageId.make("message:earlier-queue"),
          text: "earlier queued selection",
          modelSelection: composerSelection,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:steer-after-setup"),
        text: "steer after setup",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(direct ? { deliveryIntent: "steer" as const } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make("message:steer-after-setup"),
      )!;
      assert.deepEqual(queued.modelSelection, runSelection);
      for (const text of ["/compact", "/logout"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queue-${text}`),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote-${text}`),
          threadId,
          queuedRunId: maintenance.id,
          targetRunId: run.id,
        });
        const promoted = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === maintenance.id,
        )!;
        assert.equal(promoted.status, "queued");
        assert.equal(promoted.queuePosition, 1);
      }
      const command = {
        type: "queued-message.promote-to-steer" as const,
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queued.id,
        targetRunId: run.id,
      };
      if (!direct) {
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
      }
      let secondQueuedId: typeof queued.id | undefined;
      if (restarting) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("second"),
          threadId,
          messageId: MessageId.make("message:second"),
          text: "second steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        secondQueuedId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === MessageId.make("message:second"),
        )!.id;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("promote-second"),
          queuedRunId: secondQueuedId,
        });
      }
      const secondReDeferred = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const secondPromoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === secondQueuedId &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* worker.drain();
      assert.deepEqual(steered, []);
      const promoted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queued.id &&
            event.payload.status === "cancelled",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("ready-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
      yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
      yield* Fiber.join(promoted);
      if (restarting) yield* Fiber.join(secondReDeferred);
      yield* worker.drain();
      if (restarting) {
        yield* Fiber.join(secondPromoted);
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "steer after setup", "second steer"],
        );
      } else {
        assert.deepEqual(steered, ["steer after setup"]);
        assert.lengthOf(started, 1);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === queued.userMessageId)?.runId,
        run.id,
      );
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "running");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("force sends multiple queued messages and can force send a requeued message again", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "multiple-promoted-messages",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queue = (text: string, commandId: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      for (const text of ["one", "two", "remaining"]) yield* queue(text, `queue-${text}`);
      const promote = Effect.fn("test.promote")(function* (text: string, commandId: string) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find(
          (run) =>
            run.status === "queued" && run.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(commandId),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
      });
      yield* promote("one", "promote-one");
      yield* promote("two", "promote-two");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two"]);

      // The completion-race fallback redispatches the same message into the queue.
      yield* queue("one", "requeue-one");
      const requeued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "message:one",
        )?.status,
        "pending",
      );
      yield* promote("one", "promote-one-again");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two", "one"]);
      assert.lengthOf(started, 1);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        final.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:remaining")],
      );
      for (const text of ["one", "two"]) {
        const items = final.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === `message:${text}`,
        );
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.status, "completed");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a message queued when send now races with a running turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("send-queued-race");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const queued = before.runs.find((run) => run.status === "queued")!;
      const error = yield* orchestrator
        .dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("send-now"),
          threadId,
          runId: queued.id,
        })
        .pipe(Effect.flip);
      yield* worker.drain();
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(started.length, 1);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.runs, before.runs);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #19210 a provider that can restart the turn must still steer, since restarting ends its native subagents
it.effect(
  "steers a changed turn-scoped selection into a running turn the provider could restart",
  () =>
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-selection-change", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const steer = (id: string, selection: ModelSelection) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.andThen(worker.drain()));

        yield* steer("steer-changed", composerSelection);
        const changed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed"]);
        assert.equal(started.length, 1);
        assert.lengthOf(changed.attempts, 1);
        assert.equal(changed.runs[0]?.status, "running");
        assert.deepEqual(changed.runs[0]?.modelSelection, runSelection);
        assert.deepEqual(changed.thread.modelSelection, composerSelection);

        yield* steer("steer-reverted", runSelection);
        const reverted = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted"]);
        assert.lengthOf(reverted.attempts, 1);
        assert.deepEqual(reverted.thread.modelSelection, runSelection);

        const otherSelection = {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "other",
        };
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("switched-away"),
              type: "thread.provider-switched",
              threadId,
              providerInstanceId: otherSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...reverted.thread,
                providerInstanceId: otherSelection.instanceId,
                modelSelection: otherSelection,
              },
            },
          ],
        });
        yield* steer("steer-back", runSelection);
        const back = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, ["steer-changed", "steer-reverted", "steer-back"]);
        // The adapter gets each steer's selection so it can switch the live turn, and back.
        assert.deepEqual(steeredSelections, [composerSelection, runSelection, runSelection]);
        assert.equal(back.thread.providerInstanceId, instanceId);
        assert.deepEqual(back.thread.modelSelection, runSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("restarts the turn for an image when native steering takes text only", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-text-only-attachment",
      true,
      true,
      Effect.void,
      false,
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const originalStart = before.runs[0]!.startedAt;
      assert.isNotNull(originalStart);
      yield* TestClock.adjust("10 seconds");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-image"),
        threadId,
        messageId: MessageId.make("message:steer-image"),
        text: "look at this",
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("steer-image"),
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.id, before.runs[0]?.id);
      assert.deepEqual(after.runs[0]?.startedAt, originalStart);
      assert.equal(after.attempts[0]?.status, "superseded");
      const restartedAt = yield* DateTime.now;
      assert.deepEqual(after.attempts[1]?.startedAt, restartedAt);
      assert.deepEqual(
        after.nodes.find((node) => node.id === after.runs[0]?.rootNodeId)?.startedAt,
        restartedAt,
      );
      assert.deepEqual(steered, []);
      assert.deepEqual(
        started.map((turn) => [turn.message.text, turn.message.attachments.length]),
        [
          ["first", 0],
          ["look at this", 1],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

const decodeDispatchPayload = Schema.decodeUnknownSync(
  OrchestrationV2RpcSchemas.dispatchCommand.input,
);

it("keeps held steer placement out of the dispatch RPC payload", () => {
  const request = {
    type: "message.dispatch",
    commandId: "command:client",
    threadId: "thread:client",
    messageId: "message:client",
    text: "Client message",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
    steerFollowUpOfRunId: "run:stopped",
    holdMissedSteer: true,
  };
  const decoded = decodeDispatchPayload(request);
  assert.notProperty(decoded, "holdMissedSteer");
});

const missedSteerCases = [
  "interrupted after Stop",
  "interrupted without Stop",
  "failed before delivery",
  "ambiguous first offer is never requeued on retry",
  "new Send waits behind the existing queue",
  "R-Q-D: a prompt returned after Resume arrives held",
  "R-Q-F: a missed Plan steer returns in Plan after the composer switches to Build",
] as const;

const openMissedSteerScenario = Effect.fn("test.openMissedSteerScenario")(function* ({
  events,
  started,
  startFirstTurn,
}: Pick<
  Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
  "events" | "started" | "startFirstTurn"
>) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = yield* startFirstTurn;
  const first = started[0]!;
  const projection = orchestrator.getThreadProjection(threadId);
  const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
  const running = () =>
    watch((event) => event.type === "provider-turn.updated" && event.payload.status === "running");
  const finish = Effect.fn("test.finishMissedSteerTurn")(function* (
    input: ProviderAdapter.ProviderAdapterV2TurnInput,
    status: "completed" | "interrupted" | "failed",
  ) {
    const turn = (yield* projection).providerTurns.find(
      (candidate) => candidate.runAttemptId === input.attemptId,
    )!;
    const persisted = yield* watch(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === input.runId &&
        event.payload.status === (status === "completed" ? "waiting" : status),
    );
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerTurnId: turn.id,
      providerThreadId: turn.providerThreadId,
      runOrdinal: input.runOrdinal,
      ...(status === "failed"
        ? {
            status,
            failureItemOrdinal: input.providerTurnOrdinal,
            failure: {
              class: "provider_error",
              message: "Fixture failure",
              code: null,
              retryable: null,
            },
          }
        : { status, failure: null }),
      threadDisposition: "reusable",
    });
    yield* Fiber.join(persisted);
  });
  const row = (id: MessageId) =>
    projection.pipe(
      Effect.map(({ runs }) =>
        runs.find((run) => run.userMessageId === id && run.status === "queued"),
      ),
    );
  const promote = Effect.fn("test.promoteMissedSteer")(function* (id: MessageId) {
    const original = (yield* row(id))!;
    yield* orchestrator.dispatch({
      type: "queued-message.promote-to-steer",
      commandId: CommandId.make("promote"),
      threadId,
      queuedRunId: original.id,
      targetRunId: first.runId,
    });
    return original;
  });
  return { orchestrator, threadId, first, projection, running, finish, row, promote };
});

const checkMissedSteer = Effect.fn("test.checkMissedSteer")(function* (
  timing: (typeof missedSteerCases)[number],
) {
  const ambiguous = timing === "ambiguous first offer is never requeued on retry";
  const newSend = timing === "new Send waits behind the existing queue";
  const earlyResume = timing === "R-Q-D: a prompt returned after Resume arrives held";
  const stopped = timing === "interrupted after Stop" || earlyResume;
  const plan =
    timing === "R-Q-F: a missed Plan steer returns in Plan after the composer switches to Build";
  const harness = yield* nextTurnSelectionHarness(
    { name: "missed-steer", interactionMode: plan ? "plan" : "default" },
    false,
    true,
    Effect.void,
    true,
    undefined,
    (input) =>
      ambiguous
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunError({
              driver,
              providerThreadId: input.providerThread.id,
              providerTurnId: input.providerTurnId,
              cause: "Fixture lost the reply after accepting the steer.",
            }),
          )
        : Effect.void,
  );
  const { started, steered, layer } = harness;
  yield* Effect.gen(function* () {
    const { orchestrator, threadId, first, projection, running, finish, row, promote } =
      yield* openMissedSteerScenario(harness);
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const store = yield* ThreadTaskStopStore;
    const steerId = MessageId.make("message:missed");
    const laterId = MessageId.make("message:later");
    const newId = MessageId.make("message:new");
    const send = (id: MessageId, startImmediately = false) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: id,
        text: id,
        attachments: [],
        ...(id === steerId ? { modelSelection: composerSelection } : {}),
        dispatchMode: { type: startImmediately ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    const resume = (id: string) =>
      orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(id),
        threadId,
      });
    const effect = outbox.firstSteer(threadId, steerId).pipe(Effect.map(Option.getOrThrow));

    yield* send(steerId);
    const original = yield* promote(steerId);
    if (plan) {
      assert.equal(first.runtimePolicy.interactionMode, "plan");
      assert.equal(original.interactionMode, "plan");
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("switch-to-build"),
        threadId,
        interactionMode: "default",
      });
    }
    if (stopped || newSend) yield* send(laterId);
    if (stopped) {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
    }
    const later = yield* row(laterId);
    const generation =
      later === undefined
        ? Effect.succeedNone
        : store.getRunQueueGeneration({ threadId, runId: later.id });
    const generationBefore = yield* generation;
    if (ambiguous) {
      yield* worker.drain();
      assert.equal((yield* effect).attemptCount, 1);
    }
    yield* finish(first, timing === "failed before delivery" ? "failed" : "interrupted");
    if (ambiguous) {
      yield* TestClock.adjust(100);
      yield* worker.drain();
      assert.deepEqual(steered, [steerId]);
      assert.lengthOf(started, 1);
      const retried = yield* effect;
      assert.deepEqual([retried.attemptCount, retried.status], [2, "pending"]);
      assert.isUndefined(yield* row(steerId));
      return;
    }
    if (newSend) {
      yield* send(newId, true);
      assert.equal((yield* row(newId))?.status, "queued");
      assert.equal(
        (yield* projection).runs.find((run) => run.id === later?.id)?.status,
        "starting",
      );
      return;
    }
    if (earlyResume) yield* resume("early-resume");
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("change-model"),
      threadId,
      modelSelection: { ...runSelection, model: "later-model" },
    });
    yield* worker.drain(1);

    const returned = yield* row(steerId);
    assert.deepEqual(steered, []);
    assert.lengthOf(started, 1);
    assert.equal(returned?.queueHoldReason, "automatic");
    assert.isTrue(returned?.queueHeld);
    const after = yield* projection;
    assert.equal(after.runs.find((run) => run.id === original.id)?.queuePosition, null);
    assert.lengthOf(
      after.runs.filter((run) => run.userMessageId === steerId && run.status === "queued"),
      1,
    );
    assert.isFalse(
      after.visibleTurnItems.some(
        ({ item }) =>
          item.type === "user_message" && item.messageId === steerId && item.runId === first.runId,
      ),
    );
    assert.deepEqual(returned?.modelSelection, composerSelection);
    assert.isUndefined(after.messages.find(({ id }) => id === steerId)?.scheduledTaskId);
    const placed = yield* effect;
    assert.deepEqual([placed.attemptCount, placed.status], [1, "succeeded"]);

    if (stopped && !earlyResume) {
      assert.equal((yield* row(laterId))?.queueHoldReason, "automatic");
      assert.isTrue(Option.isSome(generationBefore));
      assert.deepEqual(yield* generation, generationBefore);
      assert.isAbove(returned!.queuePosition!, later!.queuePosition!);
    }
    if (earlyResume) {
      const laterRunning = yield* running();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.equal(started[1]?.message.messageId, laterId);
      yield* Fiber.join(laterRunning);
      yield* finish(started[1]!, "completed");
      yield* worker.drain();
      assert.equal((yield* row(steerId))?.queueHoldReason, "automatic");
      assert.lengthOf(started, 2);
      yield* resume("resume-returned");
      yield* worker.drain();
    } else {
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.lengthOf(started, 1);
      const resumed = yield* running();
      yield* resume("resume");
      yield* worker.drain();
      assert.equal(started[1]?.message.messageId, stopped ? laterId : steerId);
      yield* Fiber.join(resumed);
      if (stopped) {
        yield* finish(started[1]!, "completed");
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
      }
    }
    const expected = stopped
      ? [first.message.messageId, laterId, steerId]
      : [first.message.messageId, steerId];
    assert.deepEqual(
      started.map((input) => input.message.messageId),
      expected,
    );
    assert.deepEqual(started.at(-1)?.modelSelection, composerSelection);
    assert.isUndefined(started.at(-1)?.message.scheduledTaskId);
    assert.deepEqual(steered, []);
    if (plan) {
      assert.equal(started.at(-1)?.runtimePolicy.interactionMode, "plan");
      assert.equal(returned?.interactionMode, "plan");
      assert.equal((yield* projection).thread.interactionMode, "default");
    }
  }).pipe(Effect.provide(layer));
});

it.effect.each(["complete", "stop-before-end", ...missedSteerCases] as const)(
  "starts a steer that missed the turn in its place on the saved next-turn selection: %s",
  (timing) =>
    Effect.gen(function* () {
      if (timing !== "complete" && timing !== "stop-before-end") {
        return yield* checkMissedSteer(timing);
      }
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-selection-follow-up-${timing}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "late steer",
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued-later"),
          threadId,
          messageId: MessageId.make("message:queued-later"),
          text: "queued later",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        if (timing === "stop-before-end") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          });
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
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
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        if (timing === "stop-before-end") {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs
            .filter((run) => run.status === "queued")
            .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
          assert.deepEqual(
            queued.map((run) => [run.userMessageId, run.queueHeld === true]),
            [
              [MessageId.make("message:steer"), false],
              [MessageId.make("message:queued-later"), false],
            ],
          );
          assert.isUndefined(queued[1]!.queueHoldReason);
          assert.isUndefined(queued[1]!.queueHoldReasons);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
        const message = projection.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
        );
        assert.equal(message?.runId, started[1]!.runId);
        assert.isAbove(
          message!.ordinal,
          Math.max(
            ...projection.turnItems
              .filter((item) => item.runId === first.runId)
              .map((item) => item.ordinal),
          ),
        );
      }).pipe(Effect.provide(layer));
    }),
);

const drainMissedSteerRetries = Effect.fn("test.drainMissedSteerRetries")(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* worker.drain();
  for (const delay of [100, 200, 400, 800]) {
    yield* TestClock.adjust(delay);
    yield* worker.drain();
  }
});

it.effect("R-Q-E: confirmed Tasks Stop all keeps a missed scheduled steer from starting", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const fake = makeExactWorkAdapter(instanceId);
    const releaseChecked = yield* Deferred.make<void>();
    const harness = yield* nextTurnSelectionHarness({
      name: "missed-scheduled-steer",
      exactWork: fake.exactWork,
      runtime: {
        databaseLayer: Layer.succeed(SqlClient.SqlClient, db),
        wrapProjectionStore: (store) => ({
          ...store,
          getHeldQueuedRuns: (threadId) =>
            store
              .getHeldQueuedRuns(threadId)
              .pipe(Effect.tap(() => Deferred.succeed(releaseChecked, undefined))),
        }),
      },
    });
    yield* Effect.gen(function* () {
      const { orchestrator, threadId, first, projection, running, finish, row, promote } =
        yield* openMissedSteerScenario(harness);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ThreadTaskStopStore;
      const owner = { environmentId: EnvironmentId.make("fixture:tasks"), threadId };
      const authority = {
        audience: "ordinary" as const,
        sessionId: AuthSessionId.make("fixture:tasks-stop"),
        principal: "fixture:task-operator",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const auth = yield* AuthSessions.AuthSessionRepository;
      const now = yield* DateTime.now;
      yield* auth.createIfAbsent({
        sessionId: authority.sessionId,
        subject: authority.principal,
        scopes: authority.scopes,
        method: "browser-session-cookie",
        client: {
          label: "Tasks fixture",
          ipAddress: null,
          userAgent: null,
          deviceType: "unknown",
          browser: null,
          os: null,
        },
        issuedAt: now,
        expiresAt: DateTime.add(now, { days: 1 }),
      });

      const current = yield* projection;
      const run = current.runs.find(({ id }) => id === first.runId)!;
      const attempt = current.attempts.find(({ id }) => id === first.attemptId)!;
      const turn = current.providerTurns.find(({ runAttemptId }) => runAttemptId === attempt.id)!;
      const providerThread = current.providerThreads.find(
        ({ id }) => id === turn.providerThreadId,
      )!;
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      const nativeTurnId = turn.nativeTurnRef?.nativeId;
      assert(nativeThreadId && nativeTurnId && providerThread.providerSessionId);
      const capture = makeExactTurnCapture({
        suffix: "missed-scheduled-steer",
        threadId,
        runId: run.id,
        providerInstanceId: instanceId,
        providerThreadId: providerThread.id,
      });
      fake.setWork({
        ...capture,
        native: {
          ...capture.native,
          attemptId: attempt.id,
          providerTurnId: turn.id,
          nativeThreadId,
          nativeTurnId,
        },
      });
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const runtime = Option.getOrThrow(yield* sessions.peek(providerThread.providerSessionId));
      yield* runtime.resumeThread({ threadId, providerThread });
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:tasks-native-run"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, providerThreadId: providerThread.id },
          },
          {
            id: EventId.make("event:tasks-native-attempt"),
            type: "run-attempt.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...attempt,
              providerThreadId: providerThread.id,
              providerTurnId: turn.id,
              nativeThreadId,
            },
          },
        ],
      });

      const actions = yield* ServerEnvironment.makeThreadTaskActionsGate(true);
      const graph = yield* Layer.build(
        layerThreadTasksForRoutes.pipe(
          Layer.provideMerge(layerThreadTaskStopRuntime),
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.succeed(ServerEnvironment.ThreadTaskActionsGate, actions),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                listForThread: () => Effect.succeed([]),
              }),
            ),
          ),
        ),
      );
      const tasks = Context.get(graph, ThreadTasksService);
      const stop = Context.get(graph, ThreadTaskStopService.ThreadTaskStopService);
      const stopWorker = Context.get(graph, ThreadTaskStopService.ThreadTaskStopWorker);
      const steerId = MessageId.make("message:scheduled-steer");
      const laterId = MessageId.make("message:scheduled-held");
      const nextId = MessageId.make("message:scheduled-next");
      const sendScheduled = (messageId: MessageId) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(messageId),
          threadId,
          messageId,
          text: messageId,
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make(`task:${messageId}`),
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* sendScheduled(steerId);
      yield* promote(steerId);
      yield* sendScheduled(laterId);
      const cut = yield* tasks.readSnapshot({ owner, authority, actions });
      assert(cut.stopAll);
      const operationId = ThreadTaskRequestId.make("11111111-2222-4111-8111-111111111111");
      yield* stop.apply({
        owner,
        authority,
        request: {
          threadId,
          requestId: operationId,
          selection: { kind: "all", actionSetStamp: cut.stopAll.actionSetStamp },
        },
      });
      const changes = yield* store.subscribeChanges;
      assert.isTrue(yield* stopWorker.runOnce);
      assert.lengthOf(fake.offered, 1);
      fake.offered[0]!.admission.observe({ kind: "terminal", status: "interrupted" });
      const receipt = Option.getOrThrow(
        yield* changes.pipe(
          Stream.filter((change) => change.operationId === operationId),
          Stream.mapEffect(() =>
            store.getOperation(operationId).pipe(Effect.map(Option.getOrThrow)),
          ),
          Stream.filter(({ operation }) => operation.settled),
          Stream.runHead,
        ),
      );
      assert.sameDeepMembers(
        receipt.targets.map(({ outcome }) => outcome),
        [
          { state: "confirmed", disposition: "held" },
          { state: "ended", terminalStatus: "interrupted" },
        ],
      );

      yield* finish(first, "interrupted");
      yield* drainMissedSteerRetries();
      const nextRunning = yield* running();
      yield* sendScheduled(nextId);
      yield* worker.drain();
      assert.equal(harness.started[1]?.message.messageId, nextId);
      yield* Fiber.join(nextRunning);
      yield* finish(harness.started[1]!, "completed");
      yield* worker.drain();
      yield* Deferred.await(releaseChecked);
      // The release check and queue promotion share this lock in the run-ended reaction.
      yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
      yield* worker.drain();
      assert.deepEqual(
        harness.started.map(({ message }) => message.messageId),
        [first.message.messageId, nextId],
      );
      assert.deepEqual(harness.steered, []);
      assert.equal((yield* row(laterId))?.queueHoldReason, "tasks_stop");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("R-Q-E: startup re-offers a delegated result whose first steer missed", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const databaseLayer = Layer.succeed(SqlClient.SqlClient, db);
    const name = "missed-delegated-completion";
    const messageId = MessageId.make("message:delegated-completion");
    const harness = yield* nextTurnSelectionHarness({ name, runtime: { databaseLayer } });
    const { threadId, afterSequence } = yield* Effect.scoped(
      Effect.gen(function* () {
        const { orchestrator, threadId, first, projection, finish } =
          yield* openMissedSteerScenario(harness);
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = (yield* projection).runs.find((run) => run.id === first.runId)!;
        const taskId = NodeId.make("task:missed-delegated-completion");
        const now = yield* DateTime.now;
        const delivery = { generation: 1, messageId, taskIds: [taskId] };
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:claimed-completion-cohort"),
              type: "run.updated",
              threadId,
              runId: parent.id,
              occurredAt: now,
              payload: {
                ...parent,
                delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery },
              },
            },
            {
              id: EventId.make("event:claimed-completion-task"),
              type: "subagent.updated",
              threadId,
              runId: parent.id,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parent.id,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Check the logs",
                title: "Log review",
                model: null,
                completionWake: "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "Log review complete",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(messageId),
          threadId,
          messageId,
          text: "Log review complete",
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
        });
        assert.isTrue(Option.isSome(yield* outbox.firstSteer(threadId, messageId)));
        yield* finish(first, "interrupted");
        yield* drainMissedSteerRetries();
        assert.deepEqual(harness.steered, []);
        assert.lengthOf(harness.started, 1);
        return { threadId, afterSequence: yield* sink.latestSequence() };
      }).pipe(Effect.provide(harness.layer)),
    );

    const restarted = yield* nextTurnSelectionHarness({
      name,
      runtime: { databaseLayer, runContinuationWorker: true },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* ProviderRuntimeRecovery.make.pipe(
        Effect.flatMap((recovery) => recovery.recover),
        Effect.provide(Layer.mergeAll(ServerSettings.layerTest({}), IdAllocator.layer)),
      );
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs
          .filter((run) => run.userMessageId === messageId && run.queueHeld)
          .map((run) => run.queueHoldReason),
        [],
      );
      yield* sink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.userMessageId === messageId &&
            event.payload.status === "starting",
        ),
        Stream.runHead,
      );
      yield* worker.drain();
      assert.deepEqual(
        restarted.started.map(({ message }) => message.messageId),
        [messageId],
      );
      assert.deepEqual(restarted.steered, []);
    }).pipe(Effect.provide(restarted.layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const layerReplayThreadMcp = McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
  Layer.provideMerge(
    Layer.merge(
      NodeCrypto.layer,
      ThreadManagementService.layer.pipe(
        Layer.provide(Layer.merge(ServerSettings.layerTest({}), CommandReceiptStore.layer)),
      ),
    ),
  ),
);

const threadAgentScope = (
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("fixture:thread-agent"),
  requestNamespace: "missed-steer",
  thread: { threadId, providerSessionId, providerInstanceId: instanceId },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

it.effect.each([
  { label: "an agent cannot promote a recovered Stop-held steer", recovered: true, agent: true },
  { label: "an agent cannot promote an ordinary Stop-held entry", recovered: false, agent: true },
  { label: "the composer can promote an ordinary Stop-held entry", recovered: false, agent: false },
] as const)("R-Q-G′: $label", ({ recovered, agent }) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const harness = yield* nextTurnSelectionHarness({
      name: "held-steer-promotion",
      runtime: { databaseLayer: Layer.succeed(SqlClient.SqlClient, db) },
    });
    yield* Effect.gen(function* () {
      const { orchestrator, threadId, first, running, finish, row, promote } =
        yield* openMissedSteerScenario(harness);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const steerId = MessageId.make("message:held");
      const scheduledId = MessageId.make("message:scheduled");
      const send = (messageId: MessageId) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(messageId),
          threadId,
          messageId,
          text: messageId,
          attachments: [],
          ...(messageId === scheduledId
            ? { scheduledTaskId: ScheduledTaskId.make("schedule:later") }
            : {}),
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* send(steerId);
      if (recovered) yield* promote(steerId);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      yield* finish(first, "interrupted");
      yield* worker.drain();
      const held = yield* row(steerId);
      assert.equal(held?.queueHoldReason, "automatic");
      assert(held?.queueHeld);

      const laterRunning = yield* running();
      yield* send(scheduledId);
      yield* worker.drain();
      yield* Fiber.join(laterRunning);
      const later = harness.started[1]!;
      assert.equal(later.message.messageId, scheduledId);
      assert.deepEqual(harness.steered, []);

      if (!agent) {
        yield* orchestrator.dispatch(
          decodeDispatchPayload({
            type: "queued-message.promote-to-steer",
            commandId: "composer-promote-held",
            threadId,
            queuedRunId: held.id,
            targetRunId: later.runId,
          }),
        );
        yield* worker.drain();
        assert.deepEqual(harness.steered, [steerId]);
        assert.isUndefined(yield* row(steerId));
        return;
      }

      const reply = yield* Effect.gen(function* () {
        const toolkit = yield* ThreadToolkit;
        const listed = yield* toolkit.handle("t3_queue", { action: "list" }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((replies) => replies.at(-1)?.result),
        );
        assert(listed && "items" in listed);
        const entry = listed.items.find(({ text }) => text === steerId);
        assert(entry);
        assert.equal(entry.queuedRunId, held.id);
        return yield* toolkit
          .handle("t3_queue", {
            action: "promote_to_steer",
            queuedRunId: entry.queuedRunId,
            targetRunId: later.runId,
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((replies) => replies.at(-1)),
          );
      }).pipe(
        Effect.provide(layerReplayThreadMcp),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          threadAgentScope(threadId, harness.opened[0]!.providerSessionId),
        ),
      );
      yield* worker.drain();
      const after = yield* row(steerId);
      assert.deepEqual(
        { refused: reply?.isFailure, steered: harness.steered, hold: after?.queueHoldReason },
        { refused: true, steered: [], hold: "automatic" },
      );
      assert.equal(after?.id, held.id);
      assert.isTrue(after?.queueHeld);
      assert.include(reply?.result, {
        code: "orchestration_error",
        message: `Queued run ${held.id} must be resumed or started explicitly before steering.`,
      });
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("R-Q-H: a missed steer answering a message-backed question is not requeued", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const harness = yield* nextTurnSelectionHarness({
      name: "missed-question-answer",
      runtime: { databaseLayer: Layer.succeed(SqlClient.SqlClient, db) },
    });
    yield* Effect.gen(function* () {
      const { orchestrator, threadId, first, projection, running, finish, row } =
        yield* openMissedSteerScenario(harness);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const nodeId = NodeId.make("node:question");
      const requestId = RuntimeRequestId.make("request:question");
      const answerId = MessageId.make(`async-answer:${requestId}`);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:question-node"),
            type: "node.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "user_input_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make("event:question-request"),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("event:question-item"),
            type: "turn-item.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:question"),
              type: "user_input_request",
              threadId,
              runId: null,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 35,
              status: "waiting",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId,
              responseMode: "message",
              questions: [{ id: "choice", header: "Choice", question: "Which test?", options: [] }],
            },
          },
        ],
      });
      const result = yield* Effect.gen(function* () {
        const toolkit = yield* ThreadToolkit;
        return yield* toolkit
          .handle("t3_pending_request", {
            action: "respond",
            requestId,
            answers: { choice: "Use the first test." },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
          );
      }).pipe(
        Effect.provide(layerReplayThreadMcp),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          threadAgentScope(threadId, harness.opened[0]!.providerSessionId),
        ),
      );
      assert.containsAllKeys(result, ["sequence"]);
      assert.include(
        (yield* projection).messages.find(({ id }) => id === answerId),
        {
          createdBy: "user",
          creationSource: "server",
        },
      );
      const steer = outbox.firstSteer(threadId, answerId).pipe(Effect.map(Option.getOrThrow));
      assert.equal((yield* steer).attemptCount, 0);
      yield* finish(first, "interrupted");
      yield* drainMissedSteerRetries();
      const settled = yield* steer;
      const returned = yield* row(answerId);

      const laterId = MessageId.make("message:after-answer");
      const laterRunning = yield* running();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(laterId),
        threadId,
        messageId: laterId,
        text: "Run the test suite",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(laterRunning);
      yield* finish(harness.started[1]!, "completed");
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      assert.deepEqual(
        {
          attempts: settled.attemptCount,
          status: settled.status,
          returnedHold: returned?.queueHoldReason,
          starts: harness.started.map(({ message }) => message.messageId),
          steered: harness.steered,
        },
        {
          attempts: 5,
          status: "failed",
          returnedHold: undefined,
          starts: [first.message.messageId, laterId],
          steered: [],
        },
      );
      assert.isUndefined(returned);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("R-Q-I: an owner-sent guest steer that misses keeps its attribution in history", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("missed-guest-steer");
    yield* Effect.gen(function* () {
      const { orchestrator, threadId, first, projection, finish, row, promote } =
        yield* openMissedSteerScenario(harness);
      const shareId = GuestShareId.make("share:guest");
      const guestMessageId = GuestMessageId.make("guest:question");
      const messageId = MessageId.make("message:guest");
      const text = "Which test covers this?";
      const name = "Sam";
      yield* orchestrator.dispatch({
        type: "thread.guest-share.open",
        commandId: CommandId.make("open-guest-share"),
        threadId,
        shareId,
        host: "fixture.test",
        expiresAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 2 })),
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-share.redeem",
        commandId: CommandId.make("redeem-guest-share"),
        threadId,
        shareId,
        guestName: name,
      });
      yield* orchestrator.dispatch({
        type: "thread.guest-message.submit",
        commandId: CommandId.make("submit-guest-message"),
        threadId,
        shareId,
        guestMessageId,
        text,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId,
        guestMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "mobile",
      });
      yield* promote(messageId);
      const readGuestAttribution = projection.pipe(
        Effect.map(({ messages }) => messages.find(({ id }) => id === messageId)?.context?.guest),
      );
      const expected = { guestMessageId, name, shareId, text };
      assert.deepEqual(yield* readGuestAttribution, expected);

      yield* finish(first, "interrupted");
      yield* drainMissedSteerRetries();

      assert.deepEqual(yield* readGuestAttribution, expected);
      assert.isUndefined(yield* row(messageId));
      assert.deepEqual(harness.steered, []);
      assert.lengthOf(harness.started, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

const declinedSteerTimings = [
  "complete",
  "stop-before-decline",
  "stop-after-decline",
  "queued-model",
  "two-steers",
] as const;

it.effect.each(declinedSteerTimings)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-declined-${timing}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const stop = orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie);
        if (timing === "stop-before-decline") beforeDecline = stop;
        const steerSelection = { ...runSelection, model: "steer-model" };
        if (timing === "queued-model") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queued-model"),
            threadId,
            messageId: MessageId.make("message:queued-model"),
            text: "already queued",
            attachments: [],
            modelSelection: composerSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          beforeDecline = Effect.forEach(["queued-later", "steer-later", "queued-last"], (id) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              dispatchMode:
                id === "steer-later"
                  ? { type: "steer_active", targetRunId: first.runId }
                  : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            }),
          ).pipe(Effect.asVoid, Effect.orDie);
        }
        if (timing === "two-steers") {
          // The second steer arrives before the first is declined.
          beforeDecline = orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer-second"),
              threadId,
              messageId: MessageId.make("message:steer-second"),
              text: "second",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.andThen(Effect.sync(() => (beforeDecline = Effect.void))),
              Effect.asVoid,
              Effect.orDie,
            );
        }
        const messageId = MessageId.make("message:declined");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "follow up",
          attachments: [],
          ...(timing === "queued-model" ? { modelSelection: steerSelection } : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (run) => run.userMessageId === messageId && run.id !== first.runId,
        );
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("steer"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.equal(started.length, 1);
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          return;
        }
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.userMessageId, messageId);
        if (timing === "queued-model") {
          assert.deepEqual(queued?.modelSelection, steerSelection);
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [
              MessageId.make("message:queued-model"),
              messageId,
              MessageId.make("message:queued-later"),
              MessageId.make("message:steer-later"),
              MessageId.make("message:queued-last"),
            ],
          );
          return;
        }
        if (timing === "two-steers") {
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [messageId, MessageId.make("message:steer-second")],
          );
          return;
        }
        if (timing === "stop-after-decline") {
          yield* stop;
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queued?.id)?.queueHeld, true);
          assert.equal(started.length, 1);
          return;
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = pending.providerTurns[0]!;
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
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        assert.equal(started[1]?.runId, queued?.id);
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #26695 cancelling a Copilot prompt to steer it kills its background agents
it.effect("queues a steer until the turn ends when the provider cannot steer it", () =>
  Effect.gen(function* () {
    const { events, started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-unsupported", false, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:steer");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, []);
      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 1);
      assert.equal(held.runs.find((run) => run.id === first.runId)?.status, "running");
      const queued = held.runs.find((run) => run.userMessageId === messageId);
      assert.equal(queued?.status, "queued");

      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const turn = held.providerTurns[0]!;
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
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();

      assert.deepEqual(interrupted, []);
      assert.equal(started.length, 2);
      assert.equal(started[1]?.runId, queued?.id);
      assert.equal(started[1]?.message.text, "follow up");
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #39404 a later agent message steers ahead of one queued behind /compact
it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "agent-order-after-compact",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const nextRunning = Effect.fn("nextRunning")(function* () {
        return yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      });
      const lock = (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
        threadId,
        Effect.void,
      );
      const finishTurn = Effect.fn("finishTurn")(function* (index: number) {
        const turnInput = started[index]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
          (candidate) => candidate.runAttemptId === turnInput.attemptId,
        )!;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turnInput.runId &&
              (event.payload.status === "waiting" || event.payload.status === "completed"),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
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
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
      });
      yield* finishTurn(0);
      const compactRunning = yield* nextRunning();
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("compact"),
        threadId,
        messageId: MessageId.make("message:compact"),
        text: "/compact",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(compactRunning);
      yield* lock;
      const sendFromAgent = (codeword: string) =>
        Effect.gen(function* () {
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${codeword}`),
            threadId,
            messageId: MessageId.make(`message:${codeword}`),
            text: codeword,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: active.id },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:orchestrator"),
          });
          yield* worker.drain();
        });
      yield* sendFromAgent("ALPHA");
      yield* sendFromAgent("BRAVO");
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
        (run) => run.status === "queued",
      );
      assert.lengthOf(queued, 2);
      assert.deepEqual(steered, []);

      const alphaRunning = yield* nextRunning();
      yield* finishTurn(1);
      yield* Fiber.join(alphaRunning);
      yield* lock;
      assert.deepEqual(
        started.map((turn) => turn.message.text.split("\n").at(-1)),
        ["first", "/compact", "ALPHA"],
      );

      yield* sendFromAgent("CHARLIE");
      const delivered = [...steered, ...started.slice(3).map((turn) => turn.message.text)]
        .map((text) => text.split("\n").at(-1))
        .filter((text) => text === "BRAVO" || text === "CHARLIE");
      // Whatever reaches the agent so far does so in send order: CHARLIE never before BRAVO.
      assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { behind: "a server notice", queued: "notice", steers: true },
  { behind: "another sender's message", queued: "other", steers: true },
  { behind: "the same sender's message", queued: "same", steers: false },
] as const)("an agent's auto send behind $behind steers: $steers", ({ queued, steers }) =>
  Effect.gen(function* () {
    const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(`agent-barrier-${queued}`);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const sender = ThreadId.make("thread:orchestrator");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        ...(queued === "notice"
          ? {
              creationSource: "server" as const,
              notification: {
                source: { kind: "system" as const },
                outcome: "completed" as const,
                summary: "Launched thread completed",
              },
            }
          : {
              creationSource: "mcp" as const,
              senderThreadId: queued === "same" ? sender : ThreadId.make("thread:other"),
            }),
      });
      const queuedIds = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.flatMap((run) => (run.status === "queued" ? [run.userMessageId] : [])),
      );
      assert.deepEqual(yield* queuedIds, [MessageId.make("message:queued")]);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("auto"),
        threadId,
        messageId: MessageId.make("message:auto"),
        text: "auto",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: active.id },
        deliveryIntent: "auto",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: sender,
      });
      assert.equal((yield* queuedIds).includes(MessageId.make("message:auto")), !steers);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #33454 a steer that restarts a completion wake run left its cohort claimed forever
const restartCompletionWake = Effect.fn("restartCompletionWake")(function* (
  harness: Pick<
    Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
    "events" | "started" | "startFirstTurn"
  >,
  siblingFinishesFirst: boolean,
  userRunBeforeWake = false,
  intentNamesTarget = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* harness.startFirstTurn;
  const watchRun = (runId: string, status: string) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const watchTurnRunning = (ordinal: number) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.ordinal === ordinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.gen(function* () {
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.runAttemptId === turn.attemptId,
      )!;
      const settled = yield* watchRun(turn.runId, "waiting");
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...providerTurn,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
    });

  const origin = harness.started[0]!;
  const firstTaskId = NodeId.make("task:steered-wake-first");
  const siblingTaskId = NodeId.make("task:steered-wake-sibling");
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [firstTaskId, siblingTaskId].map((taskId) => ({
      id: EventId.make(`event:seed:${taskId}`),
      type: "subagent.updated" as const,
      threadId,
      runId: origin.runId,
      nodeId: taskId,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:box"),
          threadId: ThreadId.make(`thread:remote:${taskId}`),
          label: "box",
        },
        nativeTaskRef: null,
        prompt: "Do background work",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: { state: "pending" as const, observedByRunId: null },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    })),
  });
  yield* finishTurn(origin);
  // The wake queues behind a user run that started after the origin run finished.
  if (userRunBeforeWake) {
    const userRunning = yield* watchTurnRunning(2);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:user-run"),
      threadId,
      messageId: MessageId.make("message:user-run"),
      text: "unrelated question",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(userRunning);
  }

  const completeTask = (taskId: NodeId) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-complete:${taskId}`),
      parentThreadId: threadId,
      taskId,
      status: "completed",
      result: `${taskId} finished`,
      stoppedThere: "ran-out",
    });
  yield* completeTask(firstTaskId);
  const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === origin.runId,
  )!.delegatedCompletion!.delivery!;
  assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:first-wake"),
    threadId,
    messageId: firstDelivery.messageId,
    text: "Delegated task completed",
    attachments: [],
    modelSelection: runSelection,
    dispatchMode: { type: "queue_after_active" },
    delegatedCompletion: {
      parentRunId: origin.runId,
      generation: firstDelivery.generation,
      taskIds: firstDelivery.taskIds,
    },
    createdBy: "agent",
    creationSource: "server",
  });
  const wakeOrdinal = userRunBeforeWake ? 3 : 2;
  const wakeRunning = yield* watchTurnRunning(wakeOrdinal);
  if (userRunBeforeWake) yield* finishTurn(harness.started[1]!);
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* Fiber.join(wakeRunning);
  const wake = harness.started[wakeOrdinal - 1]!;
  assert.equal(wake.message.messageId, firstDelivery.messageId);
  if (userRunBeforeWake) {
    // The wake's run holds a compaction, so the origin run's records are older than the window.
    const compactedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:wake-compaction"),
          type: "turn-item.updated" as const,
          threadId,
          runId: wake.runId,
          nodeId: wake.rootNodeId,
          occurredAt: compactedAt,
          payload: {
            id: TurnItemId.make("item:wake-compaction"),
            threadId,
            runId: wake.runId,
            nodeId: wake.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "completed" as const,
            title: null,
            startedAt: compactedAt,
            completedAt: compactedAt,
            updatedAt: compactedAt,
            type: "compaction" as const,
            driver,
          },
        },
      ],
    });
  }

  if (siblingFinishesFirst) {
    yield* completeTask(siblingTaskId);
  }

  // The provider cannot steer natively, so the steer restarts the wake run.
  const steeredRunning = yield* watchTurnRunning(wakeOrdinal + 1);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:steer-wake"),
    threadId,
    messageId: MessageId.make("message:steer-wake"),
    text: "also check the logs",
    attachments: [],
    modelSelection: runSelection,
    ...(intentNamesTarget
      ? { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: "restart" as const }
      : { dispatchMode: { type: "steer_active" as const, targetRunId: wake.runId } }),
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(steeredRunning);
  const steered = harness.started[wakeOrdinal]!;
  assert.equal(steered.runId, wake.runId);
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (attempt) => attempt.id === steered.attemptId,
    )?.reason,
    "steering_restart",
  );
  return {
    threadId,
    origin,
    wake,
    steered,
    firstTaskId,
    siblingTaskId,
    watchRun,
    finishTurn,
    completeTask,
  };
});

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const {
        threadId,
        origin,
        wake,
        steered,
        firstTaskId,
        siblingTaskId,
        watchRun,
        finishTurn,
        completeTask,
      } = yield* restartCompletionWake(harness, false);

      // A follow-up queued behind the wake starts once the terminal-run listener has settled it.
      const followUp = MessageId.make("message:follow-up");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:follow-up"),
        threadId,
        messageId: followUp,
        text: "follow up",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const followUpRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === followUp,
      )!;
      const followUpStarted = yield* watchRun(followUpRun.id, "starting");
      yield* finishTurn(steered);
      yield* Fiber.join(followUpStarted);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === wake.runId,
        )?.status,
        "completed",
      );

      yield* completeTask(siblingTaskId);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const tasks = new Map(
        final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
      );
      assert.deepInclude(
        final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [siblingTaskId] },
        "the sibling finished after the steered wake but no new completion wake was reserved",
      );
      assert.equal(tasks.get(siblingTaskId), "claimed");
      assert.equal(
        tasks.get(firstTaskId),
        "delivered",
        "the steered wake run's own task stays claimed after that run completed",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "settles a steered completion wake whose parent run is before the last compaction (restart by intent: %s)",
  (intentNamesTarget) =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        `steered-wake-after-compaction-${intentNamesTarget}`,
        true,
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, steered, firstTaskId, finishTurn } = yield* restartCompletionWake(
          harness,
          false,
          true,
          intentNamesTarget,
        );
        yield* finishTurn(steered);
        const tasks = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(
          tasks.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "delivered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "offers the next completion wake when a steer restarts a wake a sibling finished behind",
  () =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        "steered-completion-wake-behind",
        true,
        false,
      );
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const requests = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) => Effect.sync(() => void offers.push(request)),
        take: Effect.never,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, origin, firstTaskId, siblingTaskId } = yield* restartCompletionWake(
          harness,
          true,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const delivery = projection.runs.find((run) => run.id === origin.runId)?.delegatedCompletion
          ?.delivery;
        assert.deepInclude(delivery ?? {}, { generation: 2, taskIds: [siblingTaskId] });
        const tasks = new Map(
          projection.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.equal(tasks.get(firstTaskId), "delivered");
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.deepEqual(offers.at(-1)?.delegatedCompletion, {
          parentRunId: origin.runId,
          generation: 2,
          messageId: delivery!.messageId,
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(requests))));
    }),
);

// Codex flushes held drafts after the final answer; reserve their pre-steer position before turn end.
it.effect("keeps a held commentary draft before the steer when turn end flushes it", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-held-draft");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      const assistantItem = (id: string, text: string, streaming: boolean) =>
        ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: TurnItemId.make(id),
            threadId,
            runId: first.runId,
            nodeId: first.rootNodeId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: streaming ? "running" : "completed",
            title: null,
            startedAt: now,
            completedAt: streaming ? null : now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:${id}`),
            text,
            streaming,
          },
        }) satisfies ProviderAdapter.ProviderAdapterV2Event;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );

      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", true));
      const commentaryWritten = yield* watch(
        (event) => event.type === "turn-item.updated" && event.payload.id === "commentary",
      );
      yield* Queue.offer(events, assistantItem("commentary", "Checking the popover.", false));
      yield* Fiber.join(commentaryWritten);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "fix the popover",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      const settled = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "waiting",
      );
      yield* Queue.offer(events, assistantItem("answer", "All fixed.", false));
      yield* Queue.offer(events, assistantItem("draft", "Let me look at the", false));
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
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();

      const items = (yield* orchestrator.getThreadProjection(threadId)).turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message"
            ? [String(item.messageId)]
            : item.type === "assistant_message"
              ? [String(item.id)]
              : [],
        );
      assert.deepEqual(items, ["message:first", "draft", "commentary", "message:steer", "answer"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["auto", "deferred", "promote-edited"] as const)(
  "rejects expanded steering input before commit: %s",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, interrupted, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness(`oversized-steer-${delivery}`, true);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sink = yield* EventSink.EventSinkV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const citation = serializeAssistantCitation({
            version: 1,
            environmentId: EnvironmentId.make("env"),
            threadId,
            messageId: MessageId.make("assistant"),
            text: "\u0001".repeat(8_000),
            start: 0,
            end: 8_000,
            prefix: "",
            suffix: "",
          });
          const text = `${"x".repeat(80_000)}${citation}`;
          // Context excerpts are not part of the limit, matching the web composer's check.
          const largeContextText =
            "Read [one](t3-context://v1/terminal/one) and [two](t3-context://v1/terminal/two)";
          const context = {
            version: 1 as const,
            records: (["one", "two"] as const).map((id) => ({
              version: 1 as const,
              kind: "terminal" as const,
              contextId: ComposerContextId.make(id),
              label: id,
              terminalId: "terminal",
              terminalLabel: "Terminal",
              lineStart: 1,
              lineEnd: 1,
              text: "y".repeat(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
            })),
          };
          assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          assert.isAbove(
            expandAssistantCitationsForProvider(text).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          assert.isAbove(
            projectComposerContextForProvider({
              text: largeContextText,
              records: context.records,
            }).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          if (delivery === "deferred") {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("turn-not-ready"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...turn, status: "pending" },
                },
              ],
            });
          }
          const commandId = CommandId.make("oversized-steer");
          let command: Parameters<typeof orchestrator.dispatch>[0] = {
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make("oversized"),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: delivery === "deferred" ? "steer" : "auto",
            createdBy: "user",
            creationSource: "mobile",
          };
          if (delivery === "promote-edited") {
            yield* orchestrator.dispatch({
              ...command,
              commandId: CommandId.make("queue"),
              text: "Initially valid queued message",
              dispatchMode: { type: "queue_after_active" },
              deliveryIntent: undefined,
            });
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "queued",
            )!;
            yield* orchestrator.dispatch({
              type: "queued-run.edit",
              commandId: CommandId.make("edit"),
              threadId,
              runId: queued.id,
              text,
            });
            command = {
              type: "queued-message.promote-to-steer",
              commandId,
              threadId,
              queuedRunId: queued.id,
              targetRunId: first.runId,
            };
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          assert.equal(
            userFacingDispatchErrorMessage(error),
            "Message exceeds 120,000 characters after expanding quotes. Shorten it and try again.",
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          assert.deepEqual(yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect), []);
          yield* worker.drain();
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.deepEqual(steered, []);
          assert.deepEqual(interrupted, []);
          assert.lengthOf(started, 1);
          if (delivery === "auto") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("large-context-steer"),
              threadId,
              messageId: MessageId.make("large-context"),
              text: largeContextText,
              context,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              createdBy: "user",
              creationSource: "mobile",
            });
            yield* worker.drain();
            assert.lengthOf(steered, 1);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("steers a promoted queued message with the selection it was queued with", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-queued-selection",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: composerSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(steered, ["queued"]);
      assert.deepEqual(projection.thread.modelSelection, composerSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("steers a promoted scheduled delivery with the thread's current selection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-scheduled-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        // Bound scheduled tasks send like ScheduledTaskService: no model of their own.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled"),
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          text: "scheduled",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.deepEqual(queuedRun.modelSelection, runSelection);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, [
          '[T3 Code: scheduled task "task:scheduled" sent this prompt, not the user typing in this chat.]\n\nscheduled',
        ]);
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("steers a deferred agent message on a pick made while it waited", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, steeredSelections, layer, startFirstTurn, events } =
        yield* nextTurnSelectionHarness("deferred-agent-steer-selection");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("turn-not-ready"),
              type: "provider-turn.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...turn, status: "pending" },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent-steer"),
          threadId,
          messageId: MessageId.make("message:agent-steer"),
          text: "agent steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const deferred = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        assert.equal(deferred.steerWhenReadyRunId, started[0]!.runId);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("select-composer"),
          threadId,
          modelSelection: composerSelection,
        });
        const promoted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === deferred.id &&
              event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn: turn });
        yield* Fiber.join(promoted);
        yield* worker.drain();

        assert.lengthOf(steered, 1);
        assert.deepEqual(steeredSelections, [composerSelection]);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
          composerSelection,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const claudeSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const claudeAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: claudeSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("the Claude instance never starts a turn here"),
};

// Queues a scheduled delivery behind the Codex turn, stops that turn (Stop holds the queue), then
// switches the thread to Claude: a thread changes instance only while no run is active.
const scheduledDeliveryAfterClaudeSwitch = (name: string, text: string) =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness(
      name,
      false,
      true,
      Effect.void,
      true,
      undefined,
      undefined,
      [claudeAdapter],
    );
    const queueAndSwitch = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* harness.startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled"),
        threadId,
        messageId: MessageId.make("message:scheduled"),
        scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      assert.equal(queuedRun.providerInstanceId, instanceId);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const first = harness.started[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });
      yield* worker.drain();
      const stopped = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(stopped.find((run) => run.id === first.runId)?.status, "interrupted");
      const held = stopped.find((run) => run.id === queuedRun.id);
      assert.equal(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select-claude"),
        threadId,
        modelSelection: claudeSelection,
      });
      return { threadId, queuedRun };
    });
    return { ...harness, queueAndSwitch };
  });

it.effect("checks an edited scheduled /goal against the thread's current provider", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "edit-scheduled-goal",
        "scheduled",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        const editError = yield* orchestrator
          .dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId,
            runId: queuedRun.id,
            text: "/goal pause",
          })
          .pipe(Effect.flip);

        assert.match(String(editError.cause), /Claude goals cannot be paused or resumed/);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (message) => message.id === queuedRun.userMessageId,
          )?.text,
          "scheduled",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("checks a queued scheduled /goal against the thread's current provider at start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, queueAndSwitch } = yield* scheduledDeliveryAfterClaudeSwitch(
        "start-scheduled-goal",
        "/goal pause",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId, queuedRun } = yield* queueAndSwitch;
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId,
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failure = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === queuedRun.id,
        );
        assert.equal(started.length, 1);
        assert.equal(projection.runs.find((run) => run.id === queuedRun.id)?.status, "failed");
        assert.equal(
          failure?.type === "error" ? failure.failure.code : null,
          "queued_start_failed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("marks the model switch on a promoted message that restarts the turn", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "promote-restart-switch",
      true,
      false,
    );
    const otherSelection = { ...runSelection, model: "other-model" };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: otherSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      const promoted = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_message" && item.messageId === "message:queued",
      );
      assert.deepEqual(promoted?.type === "user_message" ? promoted.modelSwitch : undefined, {
        from: runSelection,
        to: otherSelection,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("steering-after-stop");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId,
        messageId: MessageId.make("message:queued"),
        text: "queued",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      // The worker has not delivered the interrupt yet, so the run still reads as running.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: first.runId,
        holdQueue: true,
      });

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: first.runId,
        })
        .pipe(Effect.flip);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");
      assert.deepEqual(steered, []);
      const queued = projection.runs.find((run) => run.id === queuedRun.id);
      assert.equal(queued?.status, "queued");
      assert.isTrue(queued?.queueHeld);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #32891 a restart that Stop already reached is lost
it.effect.each([false, true])(
  "refuses a steer after Stop (provider turn ready: %s)",
  (providerTurnReady) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("restart-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
        });
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("turn-not-ready"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...turn, status: "pending" },
              },
            ],
          });
        }
        const steerError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "steer",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.equal(steerError._tag, "OrchestratorDispatchError");
        assert.include(String(steerError.cause), "is stopping and cannot be steered");
        if (!providerTurnReady) {
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("restore-ready-turn"),
                type: "provider-turn.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: turn,
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart that arrives after the turn ended is lost
it.effect.each([
  { status: "completed", settled: true },
  { status: "completed", settled: false },
  { status: "interrupted", settled: true },
  { status: "interrupted", settled: false },
  { status: "cancelled", settled: false },
] as const)(
  "starts a restart that missed the turn ($status, run settled: $settled) as a new turn",
  ({ status, settled: runSettled }) =>
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `restart-after-${status}-${runSettled ? "settled" : "unsettled"}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const turnEnded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.id === turn.id &&
              event.payload.status === status,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status, completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(turnEnded);
        const settleRun = Effect.gen(function* () {
          const settled = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === first.runId &&
                event.payload.status !== "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: first.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(settled);
          yield* worker.drain();
        });
        if (runSettled) yield* settleRun;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart"),
          threadId,
          messageId: MessageId.make("message:restart"),
          text: "restart",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        if (!runSettled) {
          const restartLeftQueue = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === "message:restart" &&
                event.payload.status !== "queued",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* settleRun;
          yield* Fiber.join(restartLeftQueue);
          yield* worker.drain();
        }

        assert.deepEqual(steered, []);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "restart"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

// regression: #32891 a restart into a failed provider turn is lost
it.effect("queues a restart sent into a provider turn that failed before its run settled", () =>
  Effect.gen(function* () {
    const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "restart-after-failed-unsettled",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const turnFailed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.id === turn.id &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
      });
      yield* Fiber.join(turnFailed);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "restart",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: first.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === "message:restart")?.status,
        "queued",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues a plain send behind the stopped queue and releases its hold", () =>
  Effect.gen(function* () {
    const interruptReached = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "plain-send-after-stop",
      false,
      true,
      Deferred.succeed(interruptReached, undefined).pipe(
        Effect.andThen(Deferred.await(releaseInterrupt)),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const send = (id: string, delivery: "queue" | "auto") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          modelSelection: runSelection,
          ...(delivery === "queue"
            ? { dispatchMode: { type: "queue_after_active" } }
            : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("queued", "queue");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId,
        runId: started[0]!.runId,
        holdQueue: true,
      });
      // The provider has not stopped yet, so a plain send still resolves to a steer.
      yield* send("sent", "auto");
      // Once the stop settles, the run-update reactor promotes the queue on
      // its own fiber, so read the queue while the provider is still stopping.
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(interruptReached);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(started.length, 1);
      const queued = projection.runs
        .filter((run) => run.status === "queued")
        .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
      assert.deepEqual(
        queued.map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["queued", "sent"],
      );
      // The user sent it, so the queue they stopped runs again once the provider stops.
      assert.isFalse(queued.some((run) => run.queueHeld === true));
      yield* Deferred.succeed(releaseInterrupt, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(steered, []);
    }).pipe(Effect.provide(layer));
  }),
);

const goalHarness = Effect.fn("goalHarness")(function* (name: string, nativeGoals?: boolean) {
  const harness = yield* nextTurnSelectionHarness(
    name,
    false,
    true,
    Effect.void,
    true,
    nativeGoals,
  );
  const send = (id: string, text: string, delivery: "queue" | "auto", freshContext = false) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: ThreadId.make(`thread:${name}`),
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: [],
        modelSelection: runSelection,
        ...(freshContext ? { freshContext } : {}),
        ...(delivery === "queue"
          ? { dispatchMode: { type: "queue_after_active" } }
          : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
        createdBy: "user",
        creationSource: "web",
      });
    });
  const read = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const textOf = (run: (typeof projection.runs)[number]) =>
        projection.messages.find((message) => message.id === run.userMessageId)?.text;
      return {
        queue: projection.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
          .map(textOf),
        started: harness.started.map((turn) => turn.message.text),
        stopRequested: projection.turnItems.some(
          (item) =>
            item.type === "run_interrupt_request" && item.runId === harness.started[0]?.runId,
        ),
      };
    });
  return { ...harness, send, read };
});

it.effect.each([undefined, false, true])(
  "goal dispatch stops the active turn only with native support: %s",
  (nativeGoals) =>
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn, send, read } = yield* goalHarness(
        "goal-steer",
        nativeGoals,
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("queued", "queued", "queue");
        yield* send("goal", "/goal all tests pass", "auto");
        yield* worker.drain();

        assert.deepEqual(steered, []);
        assert.deepEqual(yield* read(threadId), {
          queue: nativeGoals === false ? ["queued", "/goal all tests pass"] : ["queued"],
          started: nativeGoals === false ? ["first"] : ["first", "/goal all tests pass"],
          stopRequested: nativeGoals !== false,
        });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("starts a goal that names no model on the thread's model ahead of a queued pick", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, read } = yield* goalHarness("goal-ahead-of-pick");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      for (const [id, text, modelSelection] of [
        ["picked", "picked", composerSelection],
        ["goal", "/goal all tests pass", undefined],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode:
            id === "picked" ? { type: "queue_after_active" } : { type: "start_immediately" },
          ...(id === "picked" ? {} : { deliveryIntent: "auto" as const }),
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* worker.drain();

      assert.deepEqual(yield* read(threadId), {
        queue: ["picked"],
        started: ["first", "/goal all tests pass"],
        stopRequested: true,
      });
      assert.deepEqual(started[1]?.modelSelection, runSelection);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts by stopping the running turn when the provider cannot interrupt-restart", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } = yield* goalHarness(
      "restart-without-interrupt-restart",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "do this instead"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts a restart that stops the running turn ahead of an older held queue", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn, send, read } =
      yield* goalHarness("restart-past-held-queue");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      yield* worker.drain();
      const secondRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("second"),
        threadId,
        messageId: MessageId.make("message:second"),
        text: "second",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: started[1]!.runId },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();

      const { queue, started: startedTexts } = yield* read(threadId);
      assert.deepEqual(
        { queue, started: startedTexts },
        {
          queue: ["queued"],
          started: [
            "first",
            ...["second", "do this instead"].map(
              (text) =>
                `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n${text}`,
            ),
          ],
        },
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reports a restart that stops the running turn as restarted", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* goalHarness("restart-send-delivery");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make("project:restart-send-delivery"),
        commandId: CommandId.make("restart"),
        threadId,
        messageId: MessageId.make("message:restart"),
        text: "do this instead",
        attachments: [],
        mode: "restart",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const sent = yield* threadManagement.sendToThread(input);
      // Stop holds the replacement before it starts; a replay must still report the restart.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-after-restart"),
        threadId,
      });
      const replayed = yield* threadManagement.sendToThread(input);

      assert.equal(started.length, 1);
      assert.deepEqual([sent.delivery, replayed.delivery], ["restarted", "restarted"]);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("replays an accepted steer after its target turn completes", () =>
  Effect.gen(function* () {
    const name = "steer-retry-after-completion";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "Please report the test result",
        attachments: [],
        mode: "steer",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const accepted = yield* threadManagement.sendToThread(input);
      assert.equal(accepted.delivery, "steered");
      yield* worker.drain();

      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === accepted.run.id &&
            event.payload.status === "waiting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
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
        runOrdinal: accepted.run.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(waiting);
      yield* worker.drain();

      const replayed = yield* threadManagement.sendToThread(input);
      assert.equal(replayed.dispatch.replayed, true);
      assert.equal(replayed.delivery, accepted.delivery);
      assert.equal(replayed.message.id, accepted.message.id);
      assert.equal(replayed.run.id, accepted.run.id);
      assert.equal(replayed.run.status, "completed");

      const fresh = yield* threadManagement
        .sendToThread({
          ...input,
          commandId: CommandId.make("fresh-steer"),
          messageId: MessageId.make("message:fresh-steer"),
        })
        .pipe(Effect.flip);
      assert.equal(fresh._tag, "ThreadManagementNoSteerableRunError");
      yield* worker.drain();
      assert.deepEqual(steered, [
        `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n${input.text}`,
      ]);
      assert.lengthOf(started, 1);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("queues a goal clear without stopping work when no goal drives it", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn, send, read } = yield* goalHarness("goal-clear");
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued", "/goal clear"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promoting a queued /context moves it first and does not steer", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("slash-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("context", "/context", "queue");
      const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:context"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["/context", "queued"],
        started: ["first"],
        stopRequested: false,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restarts the turn for a slash command sent as an explicit restart", () =>
  Effect.gen(function* () {
    const { started, steered, interrupted, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness("slash-restart", true);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-context"),
        threadId,
        messageId: MessageId.make("message:restart-context"),
        text: "/context",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "restart_active", targetRunId: started[0]!.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.lengthOf(interrupted, 1);
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["first", "/context"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("promotes a queued goal by stopping the running turn", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, send, read } =
      yield* goalHarness("goal-promote");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* send("queued", "queued", "queue");
      yield* send("goal", "/goal ship it", "queue");
      const goalRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make("message:goal"),
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: goalRun.id,
        targetRunId: started[0]!.runId,
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: ["queued"],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn for a goal an agent steers into it", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn, read } = yield* goalHarness("goal-raw-steer");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      // Agent sends carry a raw steer target and no delivery intent.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("goal"),
        threadId,
        messageId: MessageId.make("message:goal"),
        text: "/goal ship it",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal ship it"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

// A fresh message skips compaction as its own turn, which steering a running turn would not.
it.effect.each(["next", "/goal ship it", "fresh next"])(
  "promoting %s into a compaction stops it and sends it next",
  (promoted) =>
    Effect.gen(function* () {
      const { events, layer, send, read, started, steered, startFirstTurn } = yield* goalHarness(
        `compaction-promote-${promoted.length}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* send("compact", "/compact", "queue");
        yield* send("queued", "queued", "queue");
        yield* send("next", promoted, "queue", promoted.startsWith("fresh"));
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === started[0]!.runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const compacting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.runAttemptId !== started[0]!.attemptId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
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
          runOrdinal: started[0]!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(compacting);
        const compactRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:compact"),
        )!;
        const nextRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("message:next"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: nextRun.id,
          targetRunId: compactRun.id,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === compactRun.id,
          ),
        );
        assert.deepEqual((yield* read(threadId)).queue, ["queued"]);
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first", "/compact", promoted],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("stops a turn that is still starting when a goal is sent into it", () =>
  Effect.gen(function* () {
    const { cwd, layer, send, started } = yield* goalHarness("goal-during-start");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:goal-during-start");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:goal-during-start"),
        title: "Goal during start",
        modelSelection: runSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      // The stopped run's end starts the queue, which then needs one more drain.
      const goalStarting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "run.updated" && event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* send("first", "first", "auto");
      yield* send("goal", "/goal all tests pass", "auto");
      yield* worker.drain();
      yield* Fiber.join(goalStarting);
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (text: string) =>
        projection.runs.find(
          (run) =>
            projection.messages.find((message) => message.id === run.userMessageId)?.text === text,
        )?.status;
      assert.equal(statusOf("first"), "interrupted");
      assert.deepEqual(
        started.map((turn) => turn.message.text),
        ["/goal all tests pass"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stops the running turn when a goal clear ends the goal driving it", () =>
  Effect.gen(function* () {
    const { events, layer, startFirstTurn, send, read, steered } =
      yield* goalHarness("goal-clear-active");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const providerThread = (yield* orchestrator.getThreadProjection(threadId))
        .providerThreads[0]!;
      const goalSeen = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider-thread.updated" && event.payload.goal?.status === "active",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, {
        type: "provider_thread.updated",
        driver,
        providerThread: {
          ...providerThread,
          goal: { objective: "all tests pass", status: "active" },
        },
      });
      yield* Fiber.join(goalSeen);
      yield* send("clear", "/goal clear", "auto");
      yield* worker.drain();

      assert.deepEqual(steered, []);
      assert.deepEqual(yield* read(threadId), {
        queue: [],
        started: ["first", "/goal clear"],
        stopRequested: true,
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a side chat that opens with /goal gets its context on the next question", () =>
  Effect.gen(function* () {
    const { events, layer, started, startFirstTurn } = yield* goalHarness("side-chat-goal");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentId = yield* startFirstTurn;
      const sideChatId = ThreadId.make("thread:side-chat-goal-child");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: parentId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const ask = (id: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: sideChatId,
          messageId: MessageId.make(`message:${id}`),
          text,
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const sideChatEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.threadId === sideChatId && matches(event)),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const running = yield* sideChatEvent(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const settled = yield* sideChatEvent(
        (event) => event.type === "run.updated" && event.payload.status === "waiting",
      );
      yield* ask("goal", "/goal clear");
      yield* worker.drain();
      yield* Fiber.join(running);
      const turn = (yield* orchestrator.getThreadProjection(sideChatId)).providerTurns[0]!;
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
        runOrdinal: started[1]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* ask("question", "What is the main thread doing?");
      yield* worker.drain();

      const [first, goal, question] = started.map((turn) => turn.message.text);
      assert.deepEqual([first, goal], ["first", "/goal clear"]);
      assert.include(question, "You are in a side chat beside the main thread.");
      assert.include(question, "- User: first");
      assert.isTrue(question?.endsWith("What is the main thread doing?"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["ordinary", "trusted-operator"] as const)(
  "keeps Tasks-held deferred steers from delivering across readiness orderings and explicit promote-to-steer (%s)",
  (audience) =>
    Effect.gen(function* () {
      const makeControlledSteerHarness = (
        name: string,
        onDeferredSteerCheck?: () => Effect.Effect<void>,
      ) =>
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace(name);
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const steered: Array<string> = [];
          const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
          const turnStarted = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2TurnInput>();
          const emitNativeReady = yield* Deferred.make<void>();
          const nativeEventOffered = yield* Deferred.make<void>();
          const firstSteerDelivered = yield* Deferred.make<string>();
          const capabilities = {
            ...CodexProviderCapabilitiesV2,
            turns: {
              ...CodexProviderCapabilitiesV2.turns,
              supportsActiveSteering: true,
              supportsSteeringByInterruptRestart: false,
            },
          };
          const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(capabilities),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
            openSession: (input) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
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
                    model: runSelection.model,
                    capabilities,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(events),
                  ensureThread: ({ threadId }) =>
                    Effect.succeed({
                      id: ProviderThreadId.make(`provider-thread:${threadId}`),
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: input.providerSessionId,
                      appThreadId: threadId,
                      ownerNodeId: null,
                      nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                      nativeConversationHeadRef: null,
                      status: "idle",
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                      handoffIds: [],
                      forkedFrom: null,
                      createdAt: now,
                      updatedAt: now,
                    }),
                  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                  startTurn: (turn) =>
                    Effect.gen(function* () {
                      started.push(turn);
                      yield* Deferred.succeed(turnStarted, turn);
                      yield* Deferred.await(emitNativeReady).pipe(
                        Effect.andThen(
                          Queue.offer(events, {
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
                          }),
                        ),
                        Effect.andThen(Deferred.succeed(nativeEventOffered, undefined)),
                        Effect.forkDetach,
                      );
                    }),
                  compactThread: () => Effect.void,
                  steerTurn: (turn) =>
                    Effect.sync(() => {
                      steered.push(turn.message.text);
                    }).pipe(
                      Effect.andThen(Deferred.succeed(firstSteerDelivered, turn.message.text)),
                      Effect.asVoid,
                    ),
                  interruptTurn: () => Effect.void,
                  respondToRuntimeRequest: () => Effect.void,
                  readThreadSnapshot: () => Effect.die("unused"),
                  rollbackThread: () => Effect.die("unused"),
                  forkThread: () => Effect.die("unused"),
                };
              }),
          };
          const layer = ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              runEffectWorker: false,
              ...(onDeferredSteerCheck === undefined
                ? {}
                : {
                    wrapProjectionStore: (store) => ({
                      ...store,
                      getThreadRecords: ((threadId, fields, options) => {
                        const result = store.getThreadRecords(threadId, fields, options);
                        const isDeferredSteerProbe =
                          fields.length === 1 &&
                          fields[0] === "runs" &&
                          options?.runStatuses?.length === 2 &&
                          options.runStatuses.includes("queued") &&
                          options.runStatuses.includes("running");
                        return isDeferredSteerProbe
                          ? result.pipe(Effect.tap(() => onDeferredSteerCheck()))
                          : result;
                      }) as typeof store.getThreadRecords,
                    }),
                  }),
            },
          );
          return {
            cwd,
            layer,
            started,
            steered,
            turnStarted,
            emitNativeReady,
            nativeEventOffered,
            firstSteerDelivered,
          };
        });

      const makeQueueWork = (input: {
        readonly owner: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
        readonly queuedRun: OrchestrationV2ThreadProjection["runs"][number];
        readonly queueGeneration: string;
      }) => {
        const fence = {
          kind: "queue" as const,
          runId: input.queuedRun.id,
          messageId: input.queuedRun.userMessageId,
          attemptId: input.queuedRun.activeAttemptId,
          queueGeneration: input.queueGeneration,
          origin: "human" as const,
          held: false,
        };
        const selection = {
          kind: "row" as const,
          action: "removeQueued" as const,
          locator: { kind: "run" as const, runId: input.queuedRun.id },
          expectedGeneration: ThreadTaskStopService.computeThreadTaskGeneration({
            destinationEnvironmentId: input.owner.environmentId,
            threadId: input.owner.threadId,
            action: "removeQueued",
            fence,
          }),
        };
        return {
          owner: input.owner,
          ownerAvailability: "complete" as const,
          sources: [],
          backgroundOwners: [],
          rows: [],
          candidates: [
            {
              kind: "row" as const,
              owner: input.owner,
              rowKey: ThreadTaskKey.make("f".repeat(64)),
              selection,
              fence,
            },
          ],
        };
      };

      const authority = {
        principal: `tasks-deferred-steer-${audience}`,
        audience,
        sessionId: AuthSessionId.make(`sess:deferred-steer:${audience}`),
        scopes: [AuthOrchestrationOperateScope],
      };

      // Case 1: Stop all commits BEFORE native turn becomes ready.
      // A subsequent non-Tasks-held deferred steer still delivers on native readiness,
      // while the Tasks-held entry stays held and explicit promote-to-steer is refused.
      {
        const h = yield* makeControlledSteerHarness(`tasks-hold-before-ready-${audience}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const store = yield* ThreadTaskStopStore;
          const threadId = ThreadId.make(`thread:tasks-hold-before-ready:${audience}`);
          const owner = { environmentId: EnvironmentId.make("env:deferred-steer"), threadId };
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-1"),
            threadId,
            projectId: ProjectId.make("project:deferred-steer"),
            title: "Deferred steer Stop all",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: h.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first-1"),
            threadId,
            messageId: MessageId.make("message:first-1"),
            text: "first",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(h.turnStarted);
          const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-steer-1"),
            threadId,
            messageId: MessageId.make("message:user-deferred-steer"),
            text: "user-deferred-steer",
            attachments: [],
            deliveryIntent: "steer",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) =>
              candidate.userMessageId === MessageId.make("message:user-deferred-steer"),
          )!;
          assert.equal(queued.steerWhenReadyRunId, activeRun.id);

          const queueGen = Option.getOrThrow(
            yield* store.getRunQueueGeneration({ threadId, runId: queued.id }),
          );
          const work = makeQueueWork({ owner, queuedRun: queued, queueGeneration: queueGen });
          const service = yield* ThreadTaskStopService.ThreadTaskStopService.pipe(
            Effect.provide(
              Layer.fresh(ThreadTaskStopService.layer).pipe(
                Layer.provide(
                  Layer.succeed(ThreadTasksService, {
                    readLocal: () => Effect.succeed(work),
                    readSnapshot: () => Effect.die("unused"),
                    subscribe: () => Stream.empty,
                  }),
                ),
              ),
            ),
          );
          const plan = ThreadTaskStopService.planThreadTasksStopAll({ owner, audience, work });
          if (plan.kind !== "ready") return assert.fail("expected ready Stop all plan");
          const reqId = ThreadTaskRequestId.make("11111111-1111-4111-8111-111111111111");
          yield* service.apply({
            owner,
            authority,
            request: {
              threadId,
              requestId: reqId,
              selection: { kind: "all", actionSetStamp: plan.stopAll.actionSetStamp },
            },
          });
          const receipt = Option.getOrThrow(yield* store.getOperation(reqId));
          assert.deepEqual(receipt.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "held",
          });
          const heldAfterStop = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === queued.id,
          )!;
          assert.isTrue(heldAfterStop.queueHeld);
          assert.equal(heldAfterStop.queueHoldReason, "tasks_stop");
          assert.isUndefined(heldAfterStop.steerWhenReadyRunId);

          // Enqueue an unrelated non-Tasks-held deferred steer (agent send inherits automatic hold,
          // does not release the Tasks hold, and proves legacy deferred steer still fires).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-legacy-steer-1"),
            threadId,
            messageId: MessageId.make("message:legacy-deferred-steer"),
            text: "legacy-deferred-steer",
            attachments: [],
            deliveryIntent: "steer",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const legacyQueued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) =>
              candidate.userMessageId === MessageId.make("message:legacy-deferred-steer"),
          )!;
          assert.equal(legacyQueued.steerWhenReadyRunId, activeRun.id);
          assert.equal(legacyQueued.queueHoldReason, "automatic");

          // Native turn now becomes ready. Wait for deliverDeferredSteers to promote the
          // non-Tasks-held entry before draining the outbox worker (runEffectWorker: false).
          const legacyPromoted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === legacyQueued.id &&
                event.payload.status === "cancelled",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.succeed(h.emitNativeReady, undefined);
          yield* Fiber.join(legacyPromoted);
          yield* worker.drain();
          const deliveredText = yield* Deferred.await(h.firstSteerDelivered);
          assert.include(deliveredText, "legacy-deferred-steer");
          assert.lengthOf(h.steered, 1);
          assert.include(h.steered[0], "legacy-deferred-steer");

          const afterReady = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === queued.id,
          )!;
          assert.equal(afterReady.status, "queued");
          assert.isTrue(afterReady.queueHeld);
          assert.equal(afterReady.queueHoldReason, "tasks_stop");

          // Explicit queued-message.promote-to-steer must refuse a Tasks-held entry.
          const explicitPromoteError = yield* orchestrator
            .dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("explicit-promote-tasks-held"),
              threadId,
              queuedRunId: queued.id,
              targetRunId: activeRun.id,
            })
            .pipe(Effect.flip);
          assert.equal(explicitPromoteError._tag, "OrchestratorDispatchError");
          assert.lengthOf(h.steered, 1);
          const afterExplicit = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === queued.id,
          )!;
          assert.equal(afterExplicit.status, "queued");
          assert.isTrue(afterExplicit.queueHeld);
          assert.equal(afterExplicit.queueHoldReason, "tasks_stop");

          // Explicit queued-message.promote-to-steer still works for an entry without a Tasks hold.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-plain-agent"),
            threadId,
            messageId: MessageId.make("message:plain-agent"),
            text: "plain-agent-promote",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const plainQueued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.userMessageId === MessageId.make("message:plain-agent"),
          )!;
          assert.equal(plainQueued.queueHoldReason, "automatic");
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("explicit-promote-plain"),
            threadId,
            queuedRunId: plainQueued.id,
            targetRunId: activeRun.id,
          });
          yield* worker.drain();
          assert.lengthOf(h.steered, 2);
          assert.include(h.steered[0], "legacy-deferred-steer");
          assert.include(h.steered[1], "plain-agent-promote");
        }).pipe(Effect.provide(h.layer));
      }

      // Case 2a: Native turn readiness commits while Stop all holds the thread lock;
      // Stop all wins the lock first and commits the hold before deliverDeferredSteers runs.
      {
        const deferredSteerChecked = yield* Deferred.make<void>();
        const h = yield* makeControlledSteerHarness(`tasks-hold-lock-race-${audience}`, () =>
          Deferred.succeed(deferredSteerChecked, undefined).pipe(Effect.asVoid),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const store = yield* ThreadTaskStopStore;
          const threadId = ThreadId.make(`thread:tasks-hold-lock-race:${audience}`);
          const owner = { environmentId: EnvironmentId.make("env:deferred-steer"), threadId };
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-2a"),
            threadId,
            projectId: ProjectId.make("project:deferred-steer"),
            title: "Deferred steer lock race",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: h.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first-2a"),
            threadId,
            messageId: MessageId.make("message:first-2a"),
            text: "first",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(h.turnStarted);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-steer-2a"),
            threadId,
            messageId: MessageId.make("message:race-steer"),
            text: "race-steer",
            attachments: [],
            deliveryIntent: "steer",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.userMessageId === MessageId.make("message:race-steer"),
          )!;
          const queueGen = Option.getOrThrow(
            yield* store.getRunQueueGeneration({ threadId, runId: queued.id }),
          );
          const work = makeQueueWork({ owner, queuedRun: queued, queueGeneration: queueGen });
          const plan = ThreadTaskStopService.planThreadTasksStopAll({ owner, audience, work });
          if (plan.kind !== "ready") return assert.fail("expected ready Stop all plan");

          const stopInsideLock = yield* Deferred.make<void>();
          const releaseStop = yield* Deferred.make<void>();
          const service = yield* ThreadTaskStopService.ThreadTaskStopService.pipe(
            Effect.provide(
              Layer.fresh(ThreadTaskStopService.layer).pipe(
                Layer.provide(
                  Layer.succeed(ThreadTasksService, {
                    readLocal: () =>
                      Deferred.succeed(stopInsideLock, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseStop)),
                        Effect.as(work),
                      ),
                    readSnapshot: () => Effect.die("unused"),
                    subscribe: () => Stream.empty,
                  }),
                ),
              ),
            ),
          );

          const afterSeq = yield* eventSink.latestSequence();
          const turnRunningSeen = yield* eventSink
            .stream({ afterSequence: afterSeq, eventType: "provider-turn.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.threadId === threadId &&
                  stored.event.type === "provider-turn.updated" &&
                  stored.event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );

          const reqId = ThreadTaskRequestId.make("22222222-2222-4222-8222-222222222222");
          const stopFiber = yield* service
            .apply({
              owner,
              authority,
              request: {
                threadId,
                requestId: reqId,
                selection: { kind: "all", actionSetStamp: plan.stopAll.actionSetStamp },
              },
            })
            .pipe(Effect.forkChild);

          // Stop all now holds threadDispatch.withLock(threadId).
          yield* Deferred.await(stopInsideLock);
          // Native turn readiness event arrives at the adapter stream while Stop all holds the lock.
          yield* Deferred.succeed(h.emitNativeReady, undefined);
          yield* Deferred.await(h.nativeEventOffered);
          // Release Stop all so it commits the hold before RunExecutionService & deliverDeferredSteers proceed.
          yield* Deferred.succeed(releaseStop, undefined);
          yield* Fiber.join(stopFiber);
          yield* Fiber.join(turnRunningSeen);
          // Wait deterministically for deliverDeferredSteers to acquire the lock and inspect runs.
          yield* Deferred.await(deferredSteerChecked);
          yield* worker.drain();

          const receipt = Option.getOrThrow(yield* store.getOperation(reqId));
          assert.deepEqual(receipt.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "held",
          });
          assert.deepEqual(h.steered, []);
          const after = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === queued.id,
          )!;
          assert.equal(after.status, "queued");
          assert.isTrue(after.queueHeld);
          assert.equal(after.queueHoldReason, "tasks_stop");
          assert.isUndefined(after.steerWhenReadyRunId);
        }).pipe(Effect.provide(h.layer));
      }

      // Case 2b: Native turn readiness and deferred steer delivery complete BEFORE Stop all runs.
      {
        const h = yield* makeControlledSteerHarness(`tasks-ready-before-stop-${audience}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const store = yield* ThreadTaskStopStore;
          const threadId = ThreadId.make(`thread:tasks-ready-before-stop:${audience}`);
          const owner = { environmentId: EnvironmentId.make("env:deferred-steer"), threadId };
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-2b"),
            threadId,
            projectId: ProjectId.make("project:deferred-steer"),
            title: "Native ready before Stop all",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: h.cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first-2b"),
            threadId,
            messageId: MessageId.make("message:first-2b"),
            text: "first",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Deferred.await(h.turnStarted);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue-steer-2b"),
            threadId,
            messageId: MessageId.make("message:ready-first-steer"),
            text: "ready-first-steer",
            attachments: [],
            deliveryIntent: "steer",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.userMessageId === MessageId.make("message:ready-first-steer"),
          )!;
          const queueGen = Option.getOrThrow(
            yield* store.getRunQueueGeneration({ threadId, runId: queued.id }),
          );
          const preReadyWork = makeQueueWork({
            owner,
            queuedRun: queued,
            queueGeneration: queueGen,
          });
          const preReadyPlan = ThreadTaskStopService.planThreadTasksStopAll({
            owner,
            audience,
            work: preReadyWork,
          });
          if (preReadyPlan.kind !== "ready") return assert.fail("expected ready plan");

          // Native turn becomes ready and delivers the deferred steer before Stop all executes.
          const promotedBeforeStop = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === queued.id &&
                event.payload.status === "cancelled",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.succeed(h.emitNativeReady, undefined);
          yield* Fiber.join(promotedBeforeStop);
          yield* worker.drain();
          assert.equal(yield* Deferred.await(h.firstSteerDelivered), "ready-first-steer");

          const liveAfterSteer = {
            owner,
            ownerAvailability: "complete" as const,
            sources: [],
            backgroundOwners: [],
            rows: [],
            candidates: [],
          };
          const service = yield* ThreadTaskStopService.ThreadTaskStopService.pipe(
            Effect.provide(
              Layer.fresh(ThreadTaskStopService.layer).pipe(
                Layer.provide(
                  Layer.succeed(ThreadTasksService, {
                    readLocal: () => Effect.succeed(liveAfterSteer),
                    readSnapshot: () => Effect.die("unused"),
                    subscribe: () => Stream.empty,
                  }),
                ),
              ),
            ),
          );
          const reqId = ThreadTaskRequestId.make("33333333-3333-4333-8333-333333333333");
          const result = yield* service.apply({
            owner,
            authority,
            request: {
              threadId,
              requestId: reqId,
              selection: { kind: "all", actionSetStamp: preReadyPlan.stopAll.actionSetStamp },
            },
          });
          assert.isTrue(result.receipt.settled);
          assert.equal(result.receipt.totals.confirmed, 0);
          const storedRefusal = Option.getOrThrow(yield* store.getOperation(reqId));
          assert.equal(storedRefusal.operation.operationRefusalReason, "stale_action_set");
          assert.deepEqual(h.steered, ["ready-first-steer"]);
          const after = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === queued.id,
          )!;
          assert.equal(after.status, "cancelled");
        }).pipe(Effect.provide(h.layer));
      }
    }),
);

const runningProviderTurnAfter = Effect.fn("SteeringCompletion.runningProviderTurnAfter")(
  function* (threadId: ThreadId, afterSequence: number) {
    const sink = yield* EventSink.EventSinkV2;
    const envelope = yield* sink.stream({ afterSequence, eventType: "provider-turn.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.threadId === threadId &&
          event.type === "provider-turn.updated" &&
          event.payload.status === "running",
      ),
      Stream.runHead,
    );
    const event = Option.getOrThrow(envelope).event;
    if (event.type !== "provider-turn.updated") return assert.fail("expected a running turn");
    return event.payload;
  },
);

const seedDelegatedCancellationMarker = Effect.fn(
  "SteeringCompletion.seedDelegatedCancellationMarker",
)(function* (parentId: ThreadId, taskId: NodeId, runId: RunId, attemptId?: RunAttemptId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
    (candidate) => candidate.id === taskId,
  );
  assert(task);
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`fixture:delegated-cancellation:${taskId}`),
        type: "subagent.updated",
        threadId: parentId,
        nodeId: taskId,
        occurredAt: now,
        payload: {
          ...task,
          cancelledRunId: runId,
          cancelledAttemptId: attemptId,
          updatedAt: now,
        },
      },
    ],
  });
});

it.effect(
  "delivers the replacement attempt result after a persisted cancellation marker for the previous attempt",
  () =>
    Effect.gen(function* () {
      const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "tasks-delegated-restart-marker",
        true,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const parentId = yield* startFirstTurn;
        const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
        const beforeStart = yield* sink.latestSequence();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("request-delegate-with-replacement"),
          parentThreadId: parentId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Delegate with a replacement attempt",
          title: "Replacement attempt fixture",
          modelSelection: runSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        const task = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        yield* worker.drain();
        const firstTurn = yield* runningProviderTurnAfter(childThreadId, beforeStart);
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const firstAttemptId = childRun.activeAttemptId;
        assert(firstAttemptId !== null);
        assert.equal(firstTurn.runAttemptId, firstAttemptId);

        const parentCompletedAt = yield* DateTime.now;
        const parentCurrent = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("delegated-restart-marker-parent-done"),
              type: "run.updated",
              threadId: parentId,
              runId: parentRun.id,
              occurredAt: parentCompletedAt,
              payload: { ...parentCurrent, status: "completed", completedAt: parentCompletedAt },
            },
          ],
        });
        yield* seedDelegatedCancellationMarker(parentId, task.id, childRun.id, firstAttemptId);

        const beforeRestart = yield* sink.latestSequence();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-child-with-marker"),
          threadId: childThreadId,
          messageId: MessageId.make("message:restart-child-with-marker"),
          text: "Replacement attempt",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: childRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const replacementTurn = yield* runningProviderTurnAfter(childThreadId, beforeRestart);
        const replacement = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        assert.equal(replacement.id, childRun.id);
        assert.equal(replacement.status, "running");
        assert.notEqual(replacement.activeAttemptId, firstAttemptId);
        assert.equal(replacement.activeAttemptId, replacementTurn.runAttemptId);
        const taskBeforeComplete = (yield* orchestrator.getThreadProjection(
          parentId,
        )).subagents.find((candidate) => candidate.id === task.id);
        assert.equal(taskBeforeComplete?.cancelledRunId, childRun.id);
        assert.equal(taskBeforeComplete?.cancelledAttemptId, firstAttemptId);

        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("delegated-restart-marker-reply"),
              type: "message.updated",
              threadId: childThreadId,
              runId: replacement.id,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:delegated-restart-marker-reply"),
                threadId: childThreadId,
                runId: replacement.id,
                nodeId: null,
                role: "assistant",
                text: "Replacement answer",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("delegated-restart-marker-child-done"),
              type: "run.updated",
              threadId: childThreadId,
              runId: replacement.id,
              occurredAt: now,
              payload: { ...replacement, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parentAfter = yield* orchestrator.getThreadProjection(parentId);
        const settled = parentAfter.subagents.find((candidate) => candidate.id === task.id);
        assert.equal(settled?.status, "completed");
        assert.equal(settled?.result, "Replacement answer");
        assert.notEqual(settled?.completionDelivery?.state, "disposed");
        assert.isUndefined(settled?.cancelledRunId);
        assert.isUndefined(settled?.cancelledAttemptId);
        assert.deepEqual(
          parentAfter.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion?.delivery
            ?.taskIds,
          [task.id],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "evaluates attempt-scoped cancellation markers against the follow-up attempt during wake intake while preserving legacy unscoped cancellation markers",
  () =>
    Effect.gen(function* () {
      const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "tasks-delegated-followup-wake-marker",
        true,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const parentId = yield* startFirstTurn;
        const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

        const spawnFollowupDelegate = Effect.fn("SteeringCompletion.spawnFollowupDelegate")(
          function* (tag: "replacement" | "still-cancelled" | "legacy") {
            const before = yield* sink.latestSequence();
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`req-delegate-wake-${tag}`),
              parentThreadId: parentId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task: `Delegate ${tag}`,
              title: `Delegate ${tag}`,
              modelSelection: runSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const initialTask = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
              (candidate) => candidate.title === `Delegate ${tag}`,
            )!;
            const childThreadId = initialTask.childThreadId!;
            yield* worker.drain();
            const firstTurn = yield* runningProviderTurnAfter(childThreadId, before);
            const initialRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`wake-first-native-done-${tag}`),
                  type: "provider-turn.updated",
                  threadId: childThreadId,
                  runId: initialRun.id,
                  occurredAt: now,
                  payload: { ...firstTurn, status: "completed", completedAt: now },
                },
                {
                  id: EventId.make(`wake-first-reply-${tag}`),
                  type: "message.updated",
                  threadId: childThreadId,
                  runId: initialRun.id,
                  occurredAt: now,
                  payload: {
                    id: MessageId.make(`message:wake-first-reply-${tag}`),
                    threadId: childThreadId,
                    runId: initialRun.id,
                    nodeId: null,
                    role: "assistant",
                    text: `First answer ${tag}`,
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "server",
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make(`wake-first-done-${tag}`),
                  type: "run.updated",
                  threadId: childThreadId,
                  runId: initialRun.id,
                  occurredAt: now,
                  payload: { ...initialRun, status: "completed", completedAt: now },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const followupSequence = yield* sink.latestSequence();
            const followupMessageId = MessageId.make(`message:wake-followup-${tag}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`start-followup-${tag}`),
              threadId: childThreadId,
              messageId: followupMessageId,
              text: `Follow up ${tag}`,
              attachments: [],
              modelSelection: runSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            const turn = yield* runningProviderTurnAfter(childThreadId, followupSequence);
            const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (run) => run.userMessageId === followupMessageId,
            )!;
            const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
              (candidate) => candidate.id === childRun.delegatedTaskId,
            )!;
            const attemptId = childRun.activeAttemptId;
            assert(attemptId !== null);
            assert.equal(attemptId, turn.runAttemptId);
            return { task, childThreadId, childRun, attemptId };
          },
        );

        const restartFollowup = Effect.fn("SteeringCompletion.restartFollowup")(function* (
          childThreadId: ThreadId,
          runId: RunId,
          tag: string,
        ) {
          const before = yield* sink.latestSequence();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`restart-followup-${tag}`),
            threadId: childThreadId,
            messageId: MessageId.make(`message:restart-followup-${tag}`),
            text: "Replacement follow-up attempt",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "restart_active", targetRunId: runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const turn = yield* runningProviderTurnAfter(childThreadId, before);
          const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
            (candidate) => candidate.id === runId,
          )!;
          assert.equal(run.activeAttemptId, turn.runAttemptId);
          return run;
        });

        const wakeFollowup = Effect.fn("SteeringCompletion.wakeFollowup")(function* (
          childThreadId: ThreadId,
          tag: string,
        ) {
          const messageId = MessageId.make(`message:command-wake-${tag}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command-wake-${tag}`),
            threadId: childThreadId,
            messageId,
            text: "Background activity updated",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: "Background command finished",
            },
            dispatchMode: { type: "queue_after_active" },
          });
          return (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
            (candidate) => candidate.userMessageId === messageId,
          )!;
        });

        const replacement = yield* spawnFollowupDelegate("replacement");
        const stillCancelled = yield* spawnFollowupDelegate("still-cancelled");
        const legacy = yield* spawnFollowupDelegate("legacy");

        const now = yield* DateTime.now;
        const parentCurrent = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("followup-wake-marker-parent-done"),
              type: "run.updated",
              threadId: parentId,
              runId: parentRun.id,
              occurredAt: now,
              payload: { ...parentCurrent, status: "completed", completedAt: now },
            },
          ],
        });

        yield* seedDelegatedCancellationMarker(
          parentId,
          replacement.task.id,
          replacement.childRun.id,
          replacement.attemptId,
        );
        const activeReplacement = yield* restartFollowup(
          replacement.childThreadId,
          replacement.childRun.id,
          "replacement",
        );
        assert.equal(activeReplacement.delegatedTaskId, replacement.task.id);
        assert.notEqual(activeReplacement.activeAttemptId, replacement.attemptId);
        const parentBeforeWake = yield* orchestrator.getThreadProjection(parentId);
        const liveTask = parentBeforeWake.subagents.find(
          (candidate) => candidate.id === replacement.task.id,
        )!;
        const previousTaskIds = parentBeforeWake.subagents
          .filter((candidate) => candidate.childThreadId === replacement.childThreadId)
          .map((candidate) => candidate.id);
        assert.equal(previousTaskIds.length, 2);
        assert.equal(liveTask.cancelledRunId, replacement.childRun.id);
        assert.equal(liveTask.cancelledAttemptId, replacement.attemptId);
        assert.isNull(liveTask.result);

        const wakeRun = yield* wakeFollowup(replacement.childThreadId, "replacement");
        const afterTaskIds = (yield* orchestrator.getThreadProjection(parentId)).subagents
          .filter((candidate) => candidate.childThreadId === replacement.childThreadId)
          .map((candidate) => candidate.id);
        assert.equal(
          wakeRun.delegatedTaskId,
          replacement.task.id,
          "provider wake must continue the active replacement follow-up",
        );
        assert.deepEqual(afterTaskIds, previousTaskIds);

        yield* seedDelegatedCancellationMarker(
          parentId,
          stillCancelled.task.id,
          stillCancelled.childRun.id,
          stillCancelled.attemptId,
        );
        const stillCancelledWake = yield* wakeFollowup(
          stillCancelled.childThreadId,
          "still-cancelled",
        );
        assert.notEqual(stillCancelledWake.delegatedTaskId, stillCancelled.task.id);

        yield* seedDelegatedCancellationMarker(parentId, legacy.task.id, legacy.childRun.id);
        const legacyReplacement = yield* restartFollowup(
          legacy.childThreadId,
          legacy.childRun.id,
          "legacy",
        );
        assert.notEqual(legacyReplacement.activeAttemptId, legacy.attemptId);
        const legacyTask = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
          (candidate) => candidate.id === legacy.task.id,
        );
        assert.equal(legacyTask?.cancelledRunId, legacy.childRun.id);
        assert.isUndefined(legacyTask?.cancelledAttemptId);
        const legacyWake = yield* wakeFollowup(legacy.childThreadId, "legacy");
        assert.notEqual(legacyWake.delegatedTaskId, legacy.task.id);
      }).pipe(Effect.provide(layer));
    }),
);
