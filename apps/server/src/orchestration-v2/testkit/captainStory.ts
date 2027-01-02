import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

type MessageCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
type Settings = NonNullable<
  Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
>["serverSettings"];

export const captainId = ThreadId.make("captain");

/**
 * Runs `body` against the real orchestrator, with a provider whose turns run until the story ends
 * them. Nothing polls: each step waits for the stored event that shows it happened.
 */
export const captainStory = <A, E, R>(
  name: string,
  body: (story: CaptainStory) => Effect.Effect<A, E, R>,
  settings: Settings = { captainsEnabled: true },
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(name);
      const provider = makeProvider(
        cwd,
        driver,
        yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>(),
      );
      const detachRequests: DetachRequest[] = [];
      return yield* makeStory(name, cwd, provider, detachRequests).pipe(
        Effect.flatMap(body),
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerSingle(provider.adapter),
            {
              runEffectWorker: false,
              runContinuationWorker: true,
              wrapEffectOutbox: (outbox) => ({
                ...outbox,
                enqueue: (effects) => {
                  for (const effect of effects) {
                    if (effect.request.type === "provider-session.detach") {
                      detachRequests.push({
                        threadId: effect.threadId,
                        ...(effect.request.detail === undefined
                          ? {}
                          : { detail: effect.request.detail }),
                        ...(effect.request.revokeMcpCredential === undefined
                          ? {}
                          : { revokeMcpCredential: effect.request.revokeMcpCredential }),
                      });
                    }
                  }
                  return outbox.enqueue(effects);
                },
              }),
              serverSettings: {
                ...settings,
                providerInstances: { [provider.instanceId]: { driver, enabled: true } },
              },
            },
          ),
        ),
      );
    }),
  );

const makeProvider = (
  cwd: string,
  driver: ProviderDriverKind,
  events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
) => {
  const instanceId = ProviderInstanceId.make(driver);
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: ProviderAdapter.ProviderAdapterV2SteerInput[] = [];
  const unloaded: ThreadId[] = [];
  const terminal = (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    status: "completed" | "interrupted",
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
      yield* Queue.offer(events, providerTurn(turn, now, status));
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        status,
        failure: null,
        threadDisposition: "reusable",
      });
    });
  const providerTurn = (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    now: DateTime.Utc,
    status: "running" | "completed" | "interrupted",
  ): ProviderAdapter.ProviderAdapterV2Event => ({
    type: "provider_turn.updated",
    driver,
    providerTurn: {
      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
      providerThreadId: turn.providerThread.id,
      nodeId: turn.rootNodeId,
      runAttemptId: turn.attemptId,
      nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
      ordinal: turn.providerTurnOrdinal,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    },
  });
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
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
          nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" as const },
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
            model: "test-model",
            capabilities: CodexProviderCapabilitiesV2,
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
              yield* Queue.offer(events, providerTurn(turn, yield* DateTime.now, "running"));
            }),
          steerTurn: (steer) => Effect.sync(() => void steered.push(steer)),
          interruptTurn: ({ providerTurnId }) =>
            terminal(
              started.find((turn) => `provider-turn:${turn.attemptId}` === providerTurnId)!,
              "interrupted",
            ),
          unloadThread: ({ providerThread }) =>
            Effect.sync(() => void unloaded.push(providerThread.appThreadId!)),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: ({ targetThreadId }) => Effect.succeed(providerThreadFor(targetThreadId)),
        };
      }),
  };
  return { adapter, instanceId, driver, started, steered, unloaded, events, terminal };
};

type DetachRequest = {
  readonly threadId: ThreadId;
  readonly detail?: string;
  readonly revokeMcpCredential?: boolean;
};

type CaptainStory = Effect.Success<ReturnType<typeof makeStory>>;

const makeStory = Effect.fn("CaptainStory.make")(function* (
  name: string,
  cwd: string,
  provider: ReturnType<typeof makeProvider>,
  detachRequests: ReadonlyArray<DetachRequest>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const { started, steered, unloaded, events, driver, instanceId } = provider;
  const modelSelection = { instanceId, model: "test-model" };
  const history: OrchestrationV2DomainEvent[] = [];
  const waiting = new Map<
    (event: OrchestrationV2DomainEvent) => boolean,
    Deferred.Deferred<void>
  >();
  yield* orchestrator.streamDomainEvents.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        history.push(event);
        for (const [predicate, seen] of waiting) {
          if (!predicate(event)) continue;
          waiting.delete(predicate);
          yield* Deferred.succeed(seen, undefined);
        }
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  /** Waits for a stored event, or returns at once when it happened already. */
  const until = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    Effect.suspend(() => {
      if (history.some(predicate)) return Effect.void;
      const seen = Deferred.makeUnsafe<void>();
      waiting.set(predicate, seen);
      return Deferred.await(seen);
    });

  let sequence = 0;
  const next = (prefix: string) => `${prefix}:${++sequence}`;
  let settled = 0;
  /** Runs the stored effects, then waits for each turn they started to be running. */
  const drain: Effect.Effect<void> = Effect.gen(function* () {
    yield* worker.drain();
    yield* orchestrator.resumeQueuedRuns;
    yield* worker.drain();
    if (settled === started.length) return;
    for (const turn of started.slice(settled)) {
      yield* until(
        (event) =>
          event.type === "provider-turn.updated" && event.payload.runAttemptId === turn.attemptId,
      );
    }
    settled = started.length;
    yield* drain;
  }).pipe(Effect.orDie);

  type Undone<T> = T extends unknown ? Omit<T, "commandId"> : never;
  const dispatch = (command: Undone<OrchestrationV2ServerCommand>, commandId = next("command")) =>
    orchestrator
      .dispatch({
        ...command,
        commandId: CommandId.make(commandId),
      } as OrchestrationV2ServerCommand)
      .pipe(Effect.tap(() => drain));
  const create = (
    threadId: ThreadId,
    options: {
      readonly captain?: boolean;
      readonly activePromptSkills?: ReadonlyArray<string>;
    } = {},
  ) =>
    dispatch({
      type: "thread.create",
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
      ...options,
    } as Undone<OrchestrationV2ServerCommand>);
  const send = (threadId: ThreadId, text: string, options: Partial<MessageCommand> = {}) =>
    dispatch({
      type: "message.dispatch",
      threadId,
      messageId: MessageId.make(next("message")),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      deliveryIntent: "auto",
      createdBy: "user",
      creationSource: "web",
      ...options,
    });
  const turnOf = (threadId: ThreadId) => started.findLast((turn) => turn.threadId === threadId)!;
  const settledRun = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        ["waiting", "completed", "interrupted"].includes(event.payload.status),
    );
  const item = (
    threadId: ThreadId,
    fields: Pick<OrchestrationV2TurnItem, "type"> & Record<string, unknown>,
  ) =>
    Effect.gen(function* () {
      const turn = turnOf(threadId);
      const now = yield* DateTime.now;
      const id = TurnItemId.make(next("item"));
      yield* Queue.offer(events, {
        type: "turn_item.updated",
        driver,
        turnItem: {
          id,
          threadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          providerThreadId: turn.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...fields,
        } as OrchestrationV2TurnItem,
      });
      yield* until((event) => event.type === "turn-item.updated" && event.payload.id === id);
    });

  const isWake = (threadId: ThreadId) => (event: OrchestrationV2DomainEvent) =>
    event.type === "message.updated" &&
    event.threadId === threadId &&
    event.payload.delegatedCompletion !== undefined;
  const woken = new Map<ThreadId, number>();

  return {
    orchestrator,
    projections,
    history,
    unloaded,
    detachEffects: (threadId: ThreadId) =>
      Effect.sync(() => detachRequests.filter((effect) => effect.threadId === threadId)),
    until,
    drain,
    dispatch,
    create,
    send,
    advance: (duration: Parameters<typeof TestClock.adjust>[0]) => TestClock.adjust(duration),
    /** What the agent was told at the start of each of the thread's turns. */
    started: (threadId: ThreadId) =>
      started.filter((turn) => turn.threadId === threadId).map((turn) => turn.message.text),
    turns: (threadId: ThreadId) => started.filter((turn) => turn.threadId === threadId),
    steered: (threadId: ThreadId) =>
      steered.filter((steer) => steer.threadId === threadId).map((steer) => steer.message.text),
    /** Ends the thread's newest turn as its provider would, and runs what follows from it. */
    complete: (threadId: ThreadId, answer?: string) =>
      Effect.gen(function* () {
        if (answer !== undefined) {
          yield* item(threadId, {
            type: "assistant_message",
            messageId: MessageId.make(next("answer")),
            text: answer,
            streaming: false,
          });
        }
        const turn = turnOf(threadId);
        yield* provider.terminal(turn, "completed");
        yield* settledRun(turn);
        yield* drain;
      }),
    /** Waits for the next delegated result to reach the thread, and starts the turn it asks for. */
    hears: (threadId: ThreadId) =>
      Effect.gen(function* () {
        const heard = woken.get(threadId) ?? 0;
        woken.set(threadId, heard + 1);
        const wakes = new Set<unknown>();
        yield* until((event) => {
          if (isWake(threadId)(event) && event.type === "message.updated")
            wakes.add(event.payload.id);
          return wakes.size > heard;
        });
        yield* drain;
      }),
    /** Waits for the end of a turn the provider was told to interrupt. */
    stopped: (threadId: ThreadId) =>
      settledRun(turnOf(threadId)).pipe(Effect.andThen(Effect.suspend(() => drain))),
    /** What the captain tells the user with `message_user`. */
    tell: (threadId: ThreadId, text: string) =>
      item(threadId, {
        type: "dynamic_tool",
        toolName: "mcp__t3-code__message_user",
        input: { message: text },
        output: { sentMessage: text },
      }),
    compacted: (threadId: ThreadId) => item(threadId, { type: "compaction", driver }),
    promote: (threadId: ThreadId, captain = true) =>
      dispatch({ type: "thread.captain.set", threadId, captain }),
    assign: (threadId: ThreadId, captainThreadId: ThreadId) =>
      dispatch({ type: "thread.captain.assign", threadId, captainThreadId }),
    giveBack: (threadId: ThreadId, expectedCaptainThreadId?: ThreadId) =>
      dispatch({
        type: "thread.captain.assign",
        threadId,
        captainThreadId: null,
        ...(expectedCaptainThreadId === undefined ? {} : { expectedCaptainThreadId }),
      }),
    stop: (threadId: ThreadId) => dispatch({ type: "thread.stop", threadId }),
    /** The captain starts work with `delegate_task`. Returns the worker's thread. */
    delegate: (parentThreadId: ThreadId, task: string) =>
      Effect.gen(function* () {
        const turn = turnOf(parentThreadId);
        yield* dispatch({
          type: "delegated_task.request",
          parentThreadId,
          parentRunId: turn.runId,
          parentNodeId: turn.rootNodeId,
          task,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
        return subagents.at(-1)!.childThreadId!;
      }),
    statuses: (threadId: ThreadId) =>
      Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.map((run) => run.status),
      ),
    thread: (threadId: ThreadId) => projections.getThread(threadId),
    shell: (threadId: ThreadId) =>
      Effect.map(projections.getThreadShell(threadId), (shell) => shell!),
    /** The role and thread markers the captain's chat shows. */
    markers: (threadId: ThreadId) =>
      Effect.map(orchestrator.getThreadProjection(threadId), ({ turnItems }) =>
        turnItems.flatMap((entry) =>
          entry.type === "system_notice" && entry.status !== "cancelled" ? [entry.message] : [],
        ),
      ),
  };
});
