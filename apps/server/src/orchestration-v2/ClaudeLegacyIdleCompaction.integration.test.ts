import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type ContextPolicyBinding,
  type ContextPolicyCapability,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettingsModule from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const claudeSelection: ModelSelection = {
  instanceId: claudeInstanceId,
  model: "claude-opus-4-6",
};
const omlxDriver = ProviderDriverKind.make("omlx");
const omlxInstanceId = ProviderInstanceId.make("omlx");
const omlxSelection: ModelSelection = {
  instanceId: omlxInstanceId,
  model: "qwen-omlx",
};

const claudeCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
};

interface RecordedCall {
  readonly kind: "startTurn" | "compactThread";
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
}

const withClaudeHarness = <A, E, R>(
  name: string,
  options: {
    readonly threadContextPolicy?: ContextPolicyCapability;
    readonly onOpenSession?: (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) => Effect.Effect<void>;
  },
  body: (harness: {
    readonly cwd: string;
    readonly projectId: ProjectId;
    readonly settings: ServerSettingsModule.ServerSettingsService["Service"];
    readonly counts: () => { readonly getSettings: number; readonly withSettingsSnapshot: number };
    readonly resetCounts: () => void;
    readonly calls: ReadonlyArray<RecordedCall>;
    readonly liveGenerations: () => ReadonlyMap<string, string>;
    readonly createThread: (
      threadId: ThreadId,
      selection?: ModelSelection,
    ) => Effect.Effect<unknown, Orchestrator.OrchestratorV2Error>;
    readonly completeLatestTurn: (
      threadId: ThreadId,
      driver?: ProviderDriverKind,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly emitThreadBinding: (
      threadId: ThreadId,
      binding: ContextPolicyBinding,
    ) => Effect.Effect<void, never>;
    readonly setLiveQueryBinding: (
      providerSessionId: string,
      state: { readonly binding: ContextPolicyBinding; readonly windowTokens?: number } | undefined,
    ) => void;
    readonly watch: (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) => Effect.Effect<Fiber.Fiber<void, Orchestrator.OrchestratorV2Error>, never, Scope.Scope>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(name);
      const projectId = ProjectId.make(`project:${name}`);
      const claudeEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const omlxEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const calls: RecordedCall[] = [];
      const liveGenerations = new Map<string, string>();
      const liveQueryBindings = new Map<
        string,
        { readonly binding: ContextPolicyBinding; readonly windowTokens?: number }
      >();
      let getSettingsCount = 0;
      let withSettingsSnapshotCount = 0;

      const makeAdapter = (
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
        threadContextPolicy?: ContextPolicyCapability,
      ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(claudeCapabilities),
        ...(threadContextPolicy === undefined
          ? {}
          : { threadContextPolicy: Effect.succeed(threadContextPolicy) }),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            if (driver === claudeDriver && options.onOpenSession !== undefined) {
              yield* options.onOpenSession(input);
            }
            if (input.continuationGeneration !== undefined) {
              liveGenerations.set(String(input.providerSessionId), input.continuationGeneration);
            }
            const now = yield* DateTime.now;
            const providerThreadFor = (threadId: ThreadId) => ({
              id: ProviderThreadId.make(`pt:${driver}:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${driver}:${threadId}`,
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
            const recordTurn = (
              kind: "startTurn" | "compactThread",
              turn: ProviderAdapter.ProviderAdapterV2TurnInput,
            ) =>
              Effect.gen(function* () {
                calls.push({
                  kind,
                  driver,
                  threadId: turn.threadId,
                  text: turn.message.text,
                  input: turn,
                });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`turn:${driver}:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native-turn:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              });
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              ...(input.continuationGeneration === undefined
                ? {}
                : { contextPolicyGeneration: input.continuationGeneration }),
              currentContextPolicyBinding: Effect.sync(() =>
                liveQueryBindings.get(String(input.providerSessionId)),
              ),
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: input.modelSelection.model,
                capabilities: claudeCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) => Effect.succeed(providerThreadFor(threadId)),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) => recordTurn("startTurn", turn),
              compactThread: (turn) => recordTurn("compactThread", turn),
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: ({ targetThreadId }) => Effect.succeed(providerThreadFor(targetThreadId)),
            };
          }),
      });

      const baseSettingsRef = yield* Ref.make<
        ServerSettingsModule.ServerSettingsService["Service"] | null
      >(null);
      const instrumentedSettingsLayer = Layer.effect(
        ServerSettingsModule.ServerSettingsService,
        Effect.gen(function* () {
          const inner = yield* ServerSettingsModule.ServerSettingsService;
          const wrapped: ServerSettingsModule.ServerSettingsService["Service"] = {
            ...inner,
            getSettings: Effect.suspend(() => {
              getSettingsCount++;
              return inner.getSettings;
            }),
            withSettingsSnapshot: (use) =>
              Effect.suspend(() => {
                withSettingsSnapshotCount++;
                return inner.withSettingsSnapshot(use);
              }),
          };
          yield* Ref.set(baseSettingsRef, wrapped);
          return wrapped;
        }),
      ).pipe(
        Layer.provide(
          ServerSettingsModule.layerTest({
            responseStreamingMode: "turn",
            idleCompaction: "onReturn",
            providerInstances: {
              [claudeInstanceId]: { driver: claudeDriver, enabled: true },
              [omlxInstanceId]: { driver: omlxDriver, enabled: true },
            },
          }),
        ),
        Layer.orDie,
      );

      const registryLayer = ProviderAdapterRegistry.layerFromAdapters([
        makeAdapter(claudeInstanceId, claudeDriver, claudeEvents, options.threadContextPolicy),
        makeAdapter(omlxInstanceId, omlxDriver, omlxEvents),
      ]);

      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settings = (yield* Ref.get(baseSettingsRef))!;

        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );

        const awaitRunningTurn = (threadId: ThreadId, attemptId: string) =>
          Effect.gen(function* () {
            const existing = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
              (candidate) => candidate.runAttemptId === attemptId,
            );
            if (existing !== undefined) return existing;
            const seen = yield* watch(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId === threadId &&
                event.payload.runAttemptId === attemptId,
            );
            const afterWatch = (yield* orchestrator.getThreadProjection(
              threadId,
            )).providerTurns.find((candidate) => candidate.runAttemptId === attemptId);
            if (afterWatch !== undefined) {
              yield* Fiber.interrupt(seen);
              return afterWatch;
            }
            yield* Fiber.join(seen);
            return (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
              (candidate) => candidate.runAttemptId === attemptId,
            )!;
          });

        const completeLatestTurn = (
          threadId: ThreadId,
          driver: ProviderDriverKind = claudeDriver,
        ) =>
          Effect.gen(function* () {
            const turnInput = calls.findLast(
              (call) => call.threadId === threadId && call.driver === driver,
            )!.input;
            const turn = yield* awaitRunningTurn(threadId, turnInput.attemptId);
            const settled = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === turnInput.runId &&
                event.payload.status === "waiting",
            );
            const queue = driver === claudeDriver ? claudeEvents : omlxEvents;
            yield* Queue.offer(queue, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(queue, {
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
          }).pipe(Effect.orDie);

        const emitThreadBinding = (threadId: ThreadId, binding: ContextPolicyBinding) =>
          Effect.gen(function* () {
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const pt = projection.providerThreads.find(
              (candidate) => candidate.id === projection.thread.activeProviderThreadId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(
                    `binding:${threadId}:${binding.key.source}:${binding.attachment.generation}`,
                  ),
                  type: "provider-thread.updated",
                  threadId,
                  driver: claudeDriver,
                  providerInstanceId: claudeInstanceId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...pt, contextPolicyBinding: binding, updatedAt: yield* DateTime.now },
                },
              ],
            });
          }).pipe(Effect.orDie);

        const createThread = (threadId: ThreadId, selection: ModelSelection = claudeSelection) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId,
            title: "Claude legacy idle compaction",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

        return yield* body({
          cwd,
          projectId,
          settings,
          counts: () => ({
            getSettings: getSettingsCount,
            withSettingsSnapshot: withSettingsSnapshotCount,
          }),
          resetCounts: () => {
            getSettingsCount = 0;
            withSettingsSnapshotCount = 0;
          },
          calls,
          liveGenerations: () => liveGenerations,
          createThread,
          completeLatestTurn,
          emitThreadBinding,
          setLiveQueryBinding: (providerSessionId, state) => {
            if (state === undefined) liveQueryBindings.delete(providerSessionId);
            else liveQueryBindings.set(providerSessionId, state);
          },
          watch,
        });
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name }, registryLayer, {
            runEffectWorker: false,
            serverSettingsLayer: instrumentedSettingsLayer,
          }),
        ),
      );
    }),
  );

const dispatchTaggedCompact = (
  threadId: ThreadId,
  id: string,
  idleCompaction: OrchestrationV2IdleCompaction,
  options: {
    readonly creationSource?: "web" | "mobile" | "server";
    readonly dispatchMode?: "queue_after_active" | "start_immediately";
    readonly modelSelection?: ModelSelection;
  } = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:${id}`),
      messageId: MessageId.make(`msg:${id}`),
      threadId,
      text: "/compact",
      attachments: [],
      modelSelection: options.modelSelection ?? claudeSelection,
      idleCompaction,
      dispatchMode: { type: options.dispatchMode ?? "queue_after_active" },
      createdBy: options.creationSource === "server" ? "agent" : "user",
      creationSource: options.creationSource ?? "web",
    }),
  );

const dispatchPrompt = (
  threadId: ThreadId,
  id: string,
  text: string,
  options: {
    readonly creationSource?: "web" | "mobile";
    readonly dispatchMode?: "queue_after_active" | "start_immediately";
    readonly modelSelection?: ModelSelection;
  } = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:${id}`),
      messageId: MessageId.make(`msg:${id}`),
      threadId,
      text,
      attachments: [],
      modelSelection: options.modelSelection ?? claudeSelection,
      dispatchMode: { type: options.dispatchMode ?? "queue_after_active" },
      createdBy: "user",
      creationSource: options.creationSource ?? "web",
    }),
  );

describe("Claude legacy idle compaction suppression", () => {
  it.effect(
    "acknowledges mobile outbox tagged onReturn as a no-op under Off, runs the real prompt, keeps explicit untagged /compact available, and restores after reset",
    () =>
      withClaudeHarness("mobile-outbox-and-reset", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("mobile-outbox-thread");
          yield* harness.createThread(threadId);

          // Establish an initial conversation turn so /compact is valid.
          yield* dispatchPrompt(threadId, "initial", "Hello", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();
          yield* harness.completeLatestTurn(threadId);
          assert.equal(harness.calls.length, 1);

          // Client 2 sets inherited project Off.
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
          });

          // Persisted mobile outbox delivers tagged onReturn /compact followed by the real prompt.
          const compactReceipt = yield* dispatchTaggedCompact(
            threadId,
            "mobile-compact",
            "onReturn",
            {
              creationSource: "mobile",
              dispatchMode: "queue_after_active",
            },
          );
          assert.deepEqual(
            compactReceipt.storedEvents.map(({ event }) => event.type),
            ["thread.metadata-updated"],
          );
          assert.isUndefined(
            (yield* orchestrator.getThreadProjection(threadId)).messages.find(
              (message) => message.id === MessageId.make("msg:mobile-compact"),
            ),
          );
          // Replaying the same commandId replays the accepted no-op receipt.
          const replayed = yield* dispatchTaggedCompact(threadId, "mobile-compact", "onReturn", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          assert.equal(replayed.sequence, compactReceipt.sequence);
          assert.isTrue(replayed.replayed);

          yield* dispatchPrompt(threadId, "mobile-real", "Real mobile prompt", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          yield* worker.drain();
          // Compaction did not run; real prompt did.
          assert.deepEqual(
            harness.calls.map((c) => `${c.kind}:${c.text}`),
            ["startTurn:Hello", "startTurn:Real mobile prompt"],
          );
          yield* harness.completeLatestTurn(threadId);

          // Explicit untagged /compact stays available even under Off.
          yield* dispatchPrompt(threadId, "explicit-manual-compact", "/compact", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();
          assert.deepEqual(
            harness.calls.map((c) => `${c.kind}:${c.text}`),
            ["startTurn:Hello", "startTurn:Real mobile prompt", "compactThread:/compact"],
          );
          yield* harness.completeLatestTurn(threadId);

          // Thread-level providerDefaults overrides project Off -> tagged onReturn runs again.
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("cmd:thread-provider-defaults"),
            threadId,
            contextPolicy: { mode: "providerDefaults" },
          });
          yield* dispatchTaggedCompact(threadId, "after-bypass-compact", "onReturn", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          yield* worker.drain();
          assert.equal(harness.calls.at(-1)?.kind, "compactThread");
          assert.equal(harness.calls.at(-1)?.text, "/compact");
          yield* harness.completeLatestTurn(threadId);

          // Clearing the thread override inherits project Off again -> suppressed.
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("cmd:clear-thread-override"),
            threadId,
            contextPolicy: null,
          });
          const countBeforeReinherited = harness.calls.length;
          yield* dispatchTaggedCompact(threadId, "reinherited-off-compact", "onReturn", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          yield* worker.drain();
          assert.equal(harness.calls.length, countBeforeReinherited);

          // Reset project Off back to default: tagged onReturn now runs again.
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: null } },
          });
          yield* dispatchTaggedCompact(threadId, "after-reset-compact", "onReturn", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          yield* worker.drain();
          assert.equal(harness.calls.at(-1)?.kind, "compactThread");
          assert.equal(harness.calls.at(-1)?.text, "/compact");
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.isDefined(after.runs.find((r) => r.status === "running"));
        }),
      ),
  );

  it.effect(
    "cancels an already queued tagged onReturn when a second client sets Off before it starts, runs the next real prompt, and does not unhold a held prompt",
    () =>
      withClaudeHarness("two-client-queued-race", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("queued-race-thread");
          yield* harness.createThread(threadId);

          // Run 1 is active while policy is baseline.
          yield* dispatchPrompt(threadId, "run-1", "Working", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();

          // Client 1 queues tagged onReturn /compact followed by the real prompt.
          yield* dispatchTaggedCompact(threadId, "queued-compact", "onReturn", {
            dispatchMode: "queue_after_active",
          });
          yield* dispatchPrompt(threadId, "queued-real", "Follow-up prompt", {
            dispatchMode: "queue_after_active",
          });
          const whileBusy = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(whileBusy.runs.filter((run) => run.status === "queued").length, 2);

          // Client 2 sets project Off before Run 1 finishes.
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
          });

          // Run 1 completes: queued tagged compaction is dropped, real prompt runs immediately.
          yield* harness.completeLatestTurn(threadId);
          assert.deepEqual(
            harness.calls.map((c) => `${c.kind}:${c.text}`),
            ["startTurn:Working", "startTurn:Follow-up prompt"],
          );
          const afterPromotion = yield* orchestrator.getThreadProjection(threadId);
          const cancelledCompact = afterPromotion.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:queued-compact"),
          );
          assert.equal(cancelledCompact?.status, "cancelled");
          assert.isNull(cancelledCompact?.startedAt);
          yield* harness.completeLatestTurn(threadId);

          // Now verify a held queued real prompt is NOT unheld or consumed when a queued tagged
          // compaction before it is cancelled under Off.
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: null } },
          });
          yield* dispatchPrompt(threadId, "run-3", "Busy again", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();
          const busyRun3 = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === MessageId.make("msg:run-3"),
          )!;
          yield* dispatchTaggedCompact(threadId, "held-compact", "onReturn", {
            dispatchMode: "queue_after_active",
          });
          yield* dispatchPrompt(threadId, "held-real", "Must stay held", {
            dispatchMode: "queue_after_active",
          });
          // Interrupt Run 3 with holdQueue: true -> both queued runs are held.
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("cmd:interrupt-hold"),
            threadId,
            runId: busyRun3.id,
            holdQueue: true,
          });
          yield* worker.drain();
          // Client 2 sets Off; first, a newly arriving tagged onReturn no-ops without unholding heldReal.
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
          });
          yield* dispatchTaggedCompact(threadId, "fresh-noop-while-held", "onReturn", {
            dispatchMode: "queue_after_active",
          });
          yield* worker.drain();
          const afterFreshNoop = yield* orchestrator.getThreadProjection(threadId);
          const heldRealAfterNoop = afterFreshNoop.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:held-real"),
          )!;
          assert.equal(heldRealAfterNoop.status, "queued");
          assert.isTrue(heldRealAfterNoop.queueHeld);

          // Next, explicitly starting ONLY the held tagged compact entry cancels it without unholding heldReal.
          const heldCompactRun = afterFreshNoop.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:held-compact"),
          )!;
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("cmd:start-held-compact"),
            threadId,
            runId: heldCompactRun.id,
          });
          yield* worker.drain();
          const afterHeld = yield* orchestrator.getThreadProjection(threadId);
          const cancelledHeldCompact = afterHeld.runs.find((run) => run.id === heldCompactRun.id)!;
          assert.equal(cancelledHeldCompact.status, "cancelled");
          const heldReal = afterHeld.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:held-real"),
          )!;
          assert.equal(heldReal.status, "queued");
          assert.isTrue(heldReal.queueHeld);
          assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 0);
        }),
      ),
  );

  it.effect(
    "cancels an already-starting tagged compaction at provider admission when Off lands before session start or mid-open, and runs the queued real prompt",
    () =>
      Effect.gen(function* () {
        const openGate = yield* Deferred.make<void>();
        const openEntered = yield* Deferred.make<void>();
        let gateNextOpen = false;
        yield* withClaudeHarness(
          "provider-admission-race",
          {
            onOpenSession: () =>
              gateNextOpen
                ? Deferred.succeed(openEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(openGate)),
                  )
                : Effect.void,
          },
          (harness) =>
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
              const threadId = ThreadId.make("admission-race-thread");
              yield* harness.createThread(threadId);

              // Establish conversation, then close session so the next turn re-opens it.
              yield* dispatchPrompt(threadId, "seed", "Seed", {
                dispatchMode: "start_immediately",
              });
              yield* worker.drain();
              yield* harness.completeLatestTurn(threadId);

              // Case 1: Timer dispatches beforeCacheExpires into `starting` while baseline,
              // then Off is set BEFORE the worker runs ProviderTurnStartService.
              yield* dispatchTaggedCompact(threadId, "timer-starting", "beforeCacheExpires", {
                creationSource: "server",
                dispatchMode: "start_immediately",
              });
              yield* dispatchPrompt(threadId, "after-timer", "Prompt behind timer", {
                dispatchMode: "queue_after_active",
              });
              const beforeWorker = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(
                beforeWorker.runs.find(
                  (run) => run.userMessageId === MessageId.make("msg:timer-starting"),
                )?.status,
                "starting",
              );
              yield* harness.settings.updateSettings({
                projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
              });
              yield* worker.drain();
              yield* orchestrator.resumeQueuedRuns;
              yield* worker.drain();
              assert.deepEqual(
                harness.calls.map((c) => `${c.kind}:${c.text}`),
                ["startTurn:Seed", "startTurn:Prompt behind timer"],
              );
              yield* harness.completeLatestTurn(threadId);

              // Case 2: Reset to baseline, close session, start a tagged onReturn whose openSession
              // is in flight, and set Off MID-OPEN before starting -> running commits.
              yield* harness.settings.updateSettings({
                projectContextDefaults: { [harness.projectId]: { contextPolicy: null } },
              });
              const pt = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
              if (pt.providerSessionId !== null) {
                yield* sessions.close(pt.providerSessionId);
              }
              gateNextOpen = true;
              yield* dispatchTaggedCompact(threadId, "mid-open-compact", "onReturn", {
                dispatchMode: "start_immediately",
              });
              yield* dispatchPrompt(threadId, "after-mid-open", "Prompt behind mid-open", {
                dispatchMode: "queue_after_active",
              });
              const drainFiber = yield* worker.drain().pipe(Effect.forkScoped);
              yield* Deferred.await(openEntered);
              gateNextOpen = false;
              yield* harness.settings.updateSettings({
                projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
              });
              yield* Deferred.succeed(openGate, undefined);
              yield* Fiber.join(drainFiber);
              yield* orchestrator.resumeQueuedRuns;
              yield* worker.drain();
              assert.deepEqual(
                harness.calls.map((c) => `${c.kind}:${c.text}`),
                [
                  "startTurn:Seed",
                  "startTurn:Prompt behind timer",
                  "startTurn:Prompt behind mid-open",
                ],
              );
            }),
        );
      }),
  );

  it.effect(
    "suppresses tagged onReturn for a verified live applied native threshold, stops suppressing after detach, and excludes oMLX",
    () =>
      withClaudeHarness(
        "applied-threshold-and-omlx",
        {
          threadContextPolicy: {
            mode: "native",
            thresholds: 1,
            canDisableRoutine: false,
            scope: "process",
            applies: "nextSession",
            limits: { minTokens: 67_000, maxTokens: 967_000, windowReserveTokens: 33_000 },
          },
        },
        (harness) =>
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const threadId = ThreadId.make("threshold-thread");
            yield* harness.createThread(threadId);
            yield* dispatchPrompt(threadId, "init", "Initial", {
              dispatchMode: "start_immediately",
            });
            yield* worker.drain();
            yield* harness.completeLatestTurn(threadId);

            // Save project threshold and attach a verified live applied binding matching the live session.
            const saved = yield* harness.settings.updateSettings({
              projectContextDefaults: {
                [harness.projectId]: {
                  contextPolicy: {
                    mode: "threshold",
                    at: { unit: "tokens", value: 100_000 },
                  },
                },
              },
            });
            const projRevision =
              saved.projectSettingsOverrides[harness.projectId]!.contextPolicyRevision!;
            const pt = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
            const generation = harness.liveGenerations().get(String(pt.providerSessionId!))!;
            const appliedThresholdBinding: ContextPolicyBinding = {
              key: { source: "project", projectId: harness.projectId, revision: projRevision },
              basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
              attachment: {
                providerSessionId: pt.providerSessionId!,
                providerThreadId: pt.id,
                nativeThreadId: pt.nativeThreadRef!.nativeId!,
                generation,
              },
              result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
            };
            yield* harness.emitThreadBinding(threadId, appliedThresholdBinding);
            harness.setLiveQueryBinding(String(pt.providerSessionId!), {
              binding: appliedThresholdBinding,
              windowTokens: 200_000,
            });

            // Live applied threshold suppresses tagged onReturn.
            yield* dispatchTaggedCompact(threadId, "threshold-live-compact", "onReturn");
            yield* worker.drain();
            assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 0);

            // Closing the session invalidates liveness: tagged onReturn is no longer suppressed.
            yield* sessions.close(pt.providerSessionId!);
            yield* dispatchTaggedCompact(threadId, "threshold-detached-compact", "onReturn");
            yield* worker.drain();
            assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 1);

            // oMLX thread under project Off: excluded from Claude legacy idle suppression.
            yield* harness.settings.updateSettings({
              projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
            });
            const omlxThreadId = ThreadId.make("omlx-thread");
            yield* harness.createThread(omlxThreadId, omlxSelection);
            yield* dispatchPrompt(omlxThreadId, "omlx-seed", "Hello oMLX", {
              dispatchMode: "start_immediately",
              modelSelection: omlxSelection,
            });
            yield* worker.drain();
            yield* harness.completeLatestTurn(omlxThreadId, omlxDriver);
            yield* dispatchTaggedCompact(omlxThreadId, "omlx-compact", "onReturn", {
              modelSelection: omlxSelection,
            });
            yield* worker.drain();
            assert.equal(
              harness.calls.filter((c) => c.driver === omlxDriver && c.kind === "compactThread")
                .length,
              1,
            );
          }),
      ),
  );

  it.effect(
    "keeps the baseline reads on ordinary Claude sends and Stop without a context policy",
    () =>
      withClaudeHarness("no-policy-zero-reads", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("no-policy-thread");
          yield* harness.createThread(threadId);
          using records = vi.spyOn(store, "getThreadRecords");
          const reads = () => ({
            ...harness.counts(),
            threadOnlyTransactions: records.mock.calls.filter(
              ([id, fields]) => id === threadId && fields.length === 0,
            ).length,
          });
          // Warm settings once before measuring.
          yield* harness.settings.getSettings;
          harness.resetCounts();

          yield* dispatchPrompt(threadId, "ordinary-send", "Plain prompt", {
            dispatchMode: "start_immediately",
          });
          assert.deepEqual(harness.counts(), { getSettings: 0, withSettingsSnapshot: 0 });
          yield* worker.drain();
          assert.deepEqual(
            harness.calls.map(({ kind, text }) => [kind, text]),
            [["startTurn", "Plain prompt"]],
          );
          const sendReads = reads();

          harness.resetCounts();
          records.mockClear();
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("cmd:ordinary-stop"),
            threadId,
          });
          assert.deepEqual(
            { send: sendReads, stop: reads() },
            {
              send: { getSettings: 1, withSettingsSnapshot: 0, threadOnlyTransactions: 1 },
              stop: { getSettings: 0, withSettingsSnapshot: 0, threadOnlyTransactions: 0 },
            },
          );

          // Resetting to baseline leaves threadRevision stamped with contextPolicy undefined;
          // ordinary send on a reset thread still makes zero settings reads when project has no policy.
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("cmd:bypass"),
            threadId,
            contextPolicy: { mode: "providerDefaults" },
          });
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("cmd:reset"),
            threadId,
            contextPolicy: null,
          });
          assert.isDefined((yield* store.getThread(threadId)).contextPolicyRevision);
          harness.resetCounts();

          yield* dispatchPrompt(threadId, "after-reset-send", "Prompt after reset", {
            dispatchMode: "start_immediately",
          });
          assert.deepEqual(harness.counts(), { getSettings: 0, withSettingsSnapshot: 0 });
        }),
      ),
  );

  it.effect(
    "re-evaluates and cancels a starting tagged compaction when a thread override clears before the running write, advancing unheld work and keeping held work held",
    () =>
      withClaudeHarness("p1-1-thread-policy-admission-cut", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("p1-1-admission-thread");
          yield* harness.createThread(threadId);
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
          });
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("p1-1:bypass-1"),
            threadId,
            contextPolicy: { mode: "providerDefaults" },
          });
          yield* dispatchPrompt(threadId, "p1-1-seed", "Seed", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();
          yield* harness.completeLatestTurn(threadId);

          // Case 1: unheld real prompt behind the starting tagged compaction advances after cancel.
          yield* dispatchTaggedCompact(threadId, "p1-1-tag-unheld", "onReturn", {
            dispatchMode: "start_immediately",
          });
          yield* dispatchPrompt(threadId, "p1-1-unheld-real", "Unheld real prompt", {
            dispatchMode: "queue_after_active",
          });
          const pendingUnheld = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === MessageId.make("msg:p1-1-tag-unheld"),
          )!;
          const successorStarting = yield* harness.watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === MessageId.make("msg:p1-1-unheld-real") &&
              event.payload.status === "starting",
          );
          assert.equal(pendingUnheld.status, "starting");
          {
            const cutEntered = yield* Deferred.make<void>();
            const releaseCut = yield* Deferred.make<void>();
            const writeIfRunCurrent = eventSink.writeIfRunCurrent;
            let gatedOnce = false;
            using _gate = vi.spyOn(eventSink, "writeIfRunCurrent").mockImplementation((input) => {
              const write = writeIfRunCurrent(input);
              if (
                !gatedOnce &&
                input.runId === pendingUnheld.id &&
                input.events.some(
                  (event) => event.type === "run.updated" && event.payload.status === "running",
                )
              ) {
                gatedOnce = true;
                return Deferred.succeed(cutEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCut)),
                  Effect.andThen(write),
                );
              }
              return write;
            });
            const inFlight = yield* worker.drain().pipe(Effect.forkScoped);
            yield* Deferred.await(cutEntered);
            const resetId1 = CommandId.make("p1-1:reinstate-off-1");
            yield* orchestrator.dispatch({
              type: "thread.context-policy.set",
              commandId: resetId1,
              threadId,
              contextPolicy: null,
            });
            assert.equal(
              (yield* projectionStore.getThread(threadId)).contextPolicyRevision,
              resetId1,
            );
            yield* Deferred.succeed(releaseCut, undefined);
            yield* Fiber.join(inFlight);
          }
          yield* Fiber.join(successorStarting);
          yield* worker.drain();
          const afterCase1 = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterCase1.runs.find((run) => run.id === pendingUnheld.id)?.status,
            "cancelled",
          );
          assert.deepEqual(
            harness.calls.map(({ kind, text }) => [kind, text]),
            [
              ["startTurn", "Seed"],
              ["startTurn", "Unheld real prompt"],
            ],
          );
          yield* harness.completeLatestTurn(threadId);

          // Case 2: held queued real prompt behind the starting tagged compaction stays held.
          yield* orchestrator.dispatch({
            type: "thread.context-policy.set",
            commandId: CommandId.make("p1-1:bypass-2"),
            threadId,
            contextPolicy: { mode: "providerDefaults" },
          });
          yield* dispatchTaggedCompact(threadId, "p1-1-tag-held", "onReturn", {
            dispatchMode: "start_immediately",
          });
          yield* dispatchPrompt(threadId, "p1-1-held-real", "Held real prompt", {
            dispatchMode: "queue_after_active",
          });
          const beforeHold = yield* orchestrator.getThreadProjection(threadId);
          const pendingHeld = beforeHold.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:p1-1-tag-held"),
          )!;
          const queuedHeldReal = beforeHold.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:p1-1-held-real"),
          )!;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                type: "run.updated",
                id: EventId.make("p1-1-mark-real-held"),
                threadId,
                runId: queuedHeldReal.id,
                occurredAt: now,
                payload: { ...queuedHeldReal, queueHeld: true },
              },
            ],
          });
          {
            const cutEntered = yield* Deferred.make<void>();
            const releaseCut = yield* Deferred.make<void>();
            const writeIfRunCurrent = eventSink.writeIfRunCurrent;
            let gatedOnce = false;
            using _gate = vi.spyOn(eventSink, "writeIfRunCurrent").mockImplementation((input) => {
              const write = writeIfRunCurrent(input);
              if (
                !gatedOnce &&
                input.runId === pendingHeld.id &&
                input.events.some(
                  (event) => event.type === "run.updated" && event.payload.status === "running",
                )
              ) {
                gatedOnce = true;
                return Deferred.succeed(cutEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCut)),
                  Effect.andThen(write),
                );
              }
              return write;
            });
            const inFlight = yield* worker.drain().pipe(Effect.forkScoped);
            yield* Deferred.await(cutEntered);
            const resetId2 = CommandId.make("p1-1:reinstate-off-2");
            yield* orchestrator.dispatch({
              type: "thread.context-policy.set",
              commandId: resetId2,
              threadId,
              contextPolicy: null,
            });
            yield* Deferred.succeed(releaseCut, undefined);
            yield* Fiber.join(inFlight);
          }
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const afterCase2 = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterCase2.runs.find((run) => run.id === pendingHeld.id)?.status,
            "cancelled",
          );
          const heldRealAfter = afterCase2.runs.find((run) => run.id === queuedHeldReal.id)!;
          assert.equal(heldRealAfter.status, "queued");
          assert.isTrue(heldRealAfter.queueHeld);
          assert.deepEqual(
            harness.calls.map(({ kind, text }) => [kind, text]),
            [
              ["startTurn", "Seed"],
              ["startTurn", "Unheld real prompt"],
            ],
          );
        }),
      ),
  );

  it.effect("does not admit a tagged start when its current policy cannot be read", () =>
    withClaudeHarness("tagged-policy-read-failure", {}, (harness) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("tagged-policy-read-failure");
        yield* harness.createThread(threadId);
        yield* dispatchPrompt(threadId, "policy-read-seed", "Seed", {
          dispatchMode: "start_immediately",
        });
        yield* worker.drain();
        yield* harness.completeLatestTurn(threadId);
        yield* dispatchTaggedCompact(threadId, "policy-read-tag", "onReturn", {
          dispatchMode: "start_immediately",
        });
        yield* harness.settings.updateSettings({
          projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
        });

        const readError = new ProjectionStore.ProjectionStoreReadError({
          threadId,
          cause: "Injected tagged admission projection read failure",
        });
        const getThread = store.getThread;
        const getThreadRecords = store.getThreadRecords;
        using _threadRead = vi
          .spyOn(store, "getThread")
          .mockImplementation((id) => (id === threadId ? Effect.fail(readError) : getThread(id)));
        using _recordRead = vi
          .spyOn(store, "getThreadRecords")
          .mockImplementation((id, fields, filter) =>
            id === threadId && filter?.latestProviderTurnUsageOnly === "highestOrdinal"
              ? Effect.fail(readError)
              : getThreadRecords(id, fields, filter),
          );
        yield* worker.drain();
        assert.deepEqual(
          harness.calls.map(({ kind }) => kind),
          ["startTurn"],
        );
      }),
    ),
  );

  it.effect(
    "reads the latest Claude query owner policy when the original turn projection is stale",
    () =>
      Effect.gen(function* () {
        const openEntered = yield* Deferred.make<void>();
        const releaseOpen = yield* Deferred.make<void>();
        let gateNextOpen = false;
        let capturedReader:
          | ProviderAdapter.ProviderAdapterV2OpenSessionInput["readThreadContextPolicy"]
          | undefined;
        yield* withClaudeHarness(
          "p1-2-sdk-query-owner",
          {
            onOpenSession: (input) => {
              capturedReader = input.readThreadContextPolicy;
              return gateNextOpen
                ? Deferred.succeed(openEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseOpen)),
                  )
                : Effect.void;
            },
          },
          (harness) =>
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
              const threadId = ThreadId.make("p1-2-sdk-owner-thread");
              yield* harness.createThread(threadId);
              yield* harness.settings.updateSettings({
                projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
              });
              yield* orchestrator.dispatch({
                type: "thread.context-policy.set",
                commandId: CommandId.make("p1-2:initial-bypass"),
                threadId,
                contextPolicy: { mode: "providerDefaults" },
              });
              yield* dispatchPrompt(threadId, "p1-2-seed", "Seed", {
                dispatchMode: "start_immediately",
              });
              yield* worker.drain();
              yield* harness.completeLatestTurn(threadId);
              const pt = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
              assert.isNotNull(pt.nativeThreadRef);
              assert.isNotNull(pt.providerSessionId);
              yield* sessions.close(pt.providerSessionId!);
              gateNextOpen = true;
              yield* dispatchPrompt(threadId, "p1-2-send", "Real prompt", {
                dispatchMode: "start_immediately",
              });
              const inFlight = yield* worker.drain().pipe(Effect.forkScoped);
              yield* Deferred.await(openEntered);
              const resetId = CommandId.make("p1-2:reinstate-off");
              yield* orchestrator.dispatch({
                type: "thread.context-policy.set",
                commandId: resetId,
                threadId,
                contextPolicy: null,
              });
              yield* Deferred.succeed(releaseOpen, undefined);
              yield* Fiber.join(inFlight);
              const delivered = harness.calls.find((call) => call.text === "Real prompt")!;
              assert.isTrue(delivered.input.nativeThreadHasTurns);
              assert.deepEqual(delivered.input.appThread.contextPolicy, {
                mode: "providerDefaults",
              });
              assert.equal(delivered.input.appThread.contextPolicyRevision, "p1-2:initial-bypass");
              assert.isDefined(capturedReader);
              const latest = yield* capturedReader!(threadId);
              assert.isUndefined(latest?.contextPolicy);
              assert.equal(latest?.contextPolicyRevision, resetId);
              const restoreId = CommandId.make("p1-2:restore-bypass");
              yield* orchestrator.dispatch({
                type: "thread.context-policy.set",
                commandId: restoreId,
                threadId,
                contextPolicy: { mode: "providerDefaults" },
              });
              const restored = yield* capturedReader!(threadId);
              assert.equal(restored?.contextPolicyRevision, restoreId);
              assert.deepEqual(restored?.contextPolicy, { mode: "providerDefaults" });
              yield* orchestrator.dispatch({
                type: "thread.delete",
                commandId: CommandId.make("p1-2:delete"),
                threadId,
              });
              assert.isNull(yield* capturedReader!(threadId));
            }),
        );
      }),
  );

  it.effect("resolves an ordinary Claude resume owner without reading its projection", () =>
    Effect.gen(function* () {
      let readPolicy: ProviderAdapter.ProviderAdapterV2OpenSessionInput["readThreadContextPolicy"];
      yield* withClaudeHarness(
        "policyless-resume",
        {
          onOpenSession: (input) =>
            Effect.sync(() => {
              readPolicy = input.readThreadContextPolicy;
            }),
        },
        (harness) =>
          Effect.gen(function* () {
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const threadId = ThreadId.make("policyless-resume-thread");
            yield* harness.createThread(threadId);
            yield* dispatchPrompt(threadId, "policyless-seed", "Seed", {
              dispatchMode: "start_immediately",
            });
            yield* worker.drain();
            yield* harness.completeLatestTurn(threadId);
            const { providerThreads } = yield* store.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            yield* sessions.close(providerThreads[0]!.providerSessionId!);

            yield* dispatchPrompt(threadId, "policyless-resume", "Resume", {
              dispatchMode: "start_immediately",
            });
            yield* worker.drain();
            assert.isTrue(harness.calls.at(-1)?.input.nativeThreadHasTurns);
            assert.isDefined(readPolicy);
            harness.resetCounts();
            using thread = vi.spyOn(store, "getThread");
            using records = vi.spyOn(store, "getThreadRecords");
            assert.isUndefined(yield* readPolicy!(threadId));
            assert.deepEqual(
              {
                ...harness.counts(),
                ownerSelects: thread.mock.calls.length,
                threadRecordTransactions: records.mock.calls.length,
              },
              {
                getSettings: 0,
                withSettingsSnapshot: 0,
                ownerSelects: 0,
                threadRecordTransactions: 0,
              },
            );
          }),
      );
    }),
  );

  it.effect("acknowledges a busy timer without taking the settings lock", () =>
    withClaudeHarness("qa-busy-timer", {}, (harness) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("qa-busy-timer-thread");
        yield* harness.createThread(threadId);
        yield* dispatchPrompt(threadId, "qa-busy-timer-seed", "Real prompt", {
          dispatchMode: "start_immediately",
        });
        harness.resetCounts();
        const ack = yield* dispatchTaggedCompact(
          threadId,
          "qa-busy-timer-tag",
          "beforeCacheExpires",
          {
            creationSource: "server",
            dispatchMode: "start_immediately",
          },
        );
        assert.deepEqual(
          ack.storedEvents.map(({ event }) => event.type),
          ["thread.metadata-updated"],
        );
        assert.equal(harness.counts().withSettingsSnapshot, 0);
      }),
    ),
  );

  it.effect.each(["successful", "failed"] as const)(
    "acknowledges a suppressed tagged onReturn as a no-op without advancing existing runnable queued work after a %s preview",
    (preview) =>
      withClaudeHarness("p2-1-early-ack-preflight", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("p2-1-early-ack-thread");
          yield* harness.createThread(threadId);
          yield* dispatchPrompt(threadId, "p2-1-blocker", "First work", {
            dispatchMode: "start_immediately",
          });
          yield* dispatchPrompt(threadId, "p2-1-real", "Already queued real prompt", {
            dispatchMode: "queue_after_active",
          });
          yield* harness.settings.updateSettings({
            projectContextDefaults: { [harness.projectId]: { contextPolicy: { mode: "off" } } },
          });

          const before = yield* orchestrator.getThreadProjection(threadId);
          const blocker = before.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:p2-1-blocker"),
          )!;
          const real = before.runs.find(
            (run) => run.userMessageId === MessageId.make("msg:p2-1-real"),
          )!;
          assert.equal(real.status, "queued");

          // Pin the interval after blocker's terminal write and before the run-end reaction runs.
          const now = yield* DateTime.now;
          yield* eventSink.write({
            commandId: CommandId.make("command:runtime-reconcile:p2-1-blocker-ended"),
            events: [
              {
                type: "run.updated",
                id: EventId.make("p2-1-blocker-ended"),
                threadId,
                runId: blocker.id,
                occurredAt: now,
                payload: { ...blocker, status: "cancelled", completedAt: now },
              },
            ],
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.id === real.id,
            )?.status,
            "queued",
          );

          const store = yield* ProjectionStore.ProjectionStoreV2;
          const getThreadRecords = store.getThreadRecords;
          let rejectedPreviewReads = 0;
          using _previewRead = vi
            .spyOn(store, "getThreadRecords")
            .mockImplementation((id, fields, filter) => {
              if (
                preview === "failed" &&
                id === threadId &&
                fields.length === 1 &&
                fields[0] === "providerThreads" &&
                rejectedPreviewReads === 0
              ) {
                rejectedPreviewReads++;
                return Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: "Injected transient preview read failure",
                  }),
                );
              }
              return getThreadRecords(id, fields, filter);
            });
          const tagged = dispatchTaggedCompact(threadId, "p2-1-new-tag", "onReturn", {
            creationSource: "mobile",
            dispatchMode: "queue_after_active",
          });
          const result = yield* tagged.pipe(Effect.result);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.id === real.id,
            )?.status,
            "queued",
          );
          if (preview === "failed") {
            assert.equal(rejectedPreviewReads, 1);
            assert.isTrue(Result.isFailure(result));
          }
          const ack = Result.isSuccess(result) ? result.success : yield* tagged;
          assert.deepEqual(
            ack.storedEvents.map(({ event }) => event.type),
            ["thread.metadata-updated"],
          );
          // Replaying the same commandId replays the accepted no-op receipt and still leaves real queued.
          const replayed = yield* tagged;
          assert.isTrue(replayed.replayed);
          assert.equal(replayed.sequence, ack.sequence);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.runs.find((run) => run.id === real.id)?.status, "queued");
          assert.isUndefined(
            after.messages.find((message) => message.id === MessageId.make("msg:p2-1-new-tag")),
          );
        }),
      ),
  );

  it.effect(
    "does not suppress tagged compaction when a newer observed turn window contradicts the applied binding, when window evidence is missing, or when the live SDK query is replaced under the same manager generation",
    () =>
      withClaudeHarness("p2-2-threshold-window-and-query", {}, (harness) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("p2-2-threshold-thread");
          yield* harness.createThread(threadId);
          yield* dispatchPrompt(threadId, "p2-2-seed", "Seed", {
            dispatchMode: "start_immediately",
          });
          yield* worker.drain();
          yield* harness.completeLatestTurn(threadId);
          const saved = yield* harness.settings.updateSettings({
            projectContextDefaults: {
              [harness.projectId]: {
                contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              },
            },
          });
          const before = yield* orchestrator.getThreadProjection(threadId);
          const pt = before.providerThreads[0]!;
          const firstTurn = before.providerTurns[0]!;
          const revision =
            saved.projectSettingsOverrides[harness.projectId]!.contextPolicyRevision!;
          const appliedBinding: ContextPolicyBinding = {
            key: { source: "project", projectId: harness.projectId, revision },
            basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
            attachment: {
              providerSessionId: pt.providerSessionId!,
              providerThreadId: pt.id,
              nativeThreadId: pt.nativeThreadRef!.nativeId!,
              generation: harness.liveGenerations().get(String(pt.providerSessionId!))!,
            },
            result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
          };
          yield* harness.emitThreadBinding(threadId, appliedBinding);

          // Case 1: Missing current window evidence (no live query window, no contextUsage, no turn maxTokens)
          // must not self-fulfill from binding.basis.windowTokens.
          harness.setLiveQueryBinding(String(pt.providerSessionId!), { binding: appliedBinding });
          yield* dispatchTaggedCompact(threadId, "p2-2-missing-window", "onReturn");
          yield* worker.drain();
          assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 1);
          yield* harness.completeLatestTurn(threadId);

          // Case 2: Matching 200K live query window suppresses while the live SDK query owns the binding,
          // then stops suppressing immediately when that query is replaced under the SAME manager
          // generation while the old projected binding is still in SQLite (invalidation delayed).
          harness.setLiveQueryBinding(String(pt.providerSessionId!), {
            binding: appliedBinding,
            windowTokens: 200_000,
          });
          yield* dispatchTaggedCompact(threadId, "p2-2-matching-live", "onReturn");
          yield* worker.drain();
          assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 1);

          harness.setLiveQueryBinding(String(pt.providerSessionId!), undefined);
          yield* dispatchTaggedCompact(threadId, "p2-2-replaced-query", "onReturn");
          yield* worker.drain();
          assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 2);
          yield* harness.completeLatestTurn(threadId);

          // Case 3: Live query reports 200K, but a newer provider-turn observation reports a 1M window
          // (providerThread.contextUsage still unset) -> disagreement keeps legacy compaction active.
          harness.setLiveQueryBinding(String(pt.providerSessionId!), {
            binding: appliedBinding,
            windowTokens: 200_000,
          });
          const now = yield* DateTime.now;
          const latestTurn = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerTurns.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
          assert.isAbove(latestTurn.ordinal, firstTurn.ordinal);
          yield* eventSink.write({
            events: [
              {
                type: "provider-turn.updated",
                id: EventId.make("p2-2-older-window-fact"),
                threadId,
                providerInstanceId: claudeInstanceId,
                occurredAt: now,
                payload: {
                  ...firstTurn,
                  tokenUsage: {
                    usedTokens: 150_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              },
              {
                type: "provider-turn.updated",
                id: EventId.make("p2-2-newer-window-fact"),
                threadId,
                providerInstanceId: claudeInstanceId,
                occurredAt: now,
                payload: {
                  ...latestTurn,
                  tokenUsage: {
                    usedTokens: 250_000,
                    maxTokens: 1_000_000,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              },
            ],
          });
          const beforeNewer = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(beforeNewer.providerThreads[0]?.contextUsage);
          yield* dispatchTaggedCompact(threadId, "p2-2-newer-window", "onReturn");
          yield* worker.drain();
          assert.equal(harness.calls.filter((c) => c.kind === "compactThread").length, 3);
        }),
      ),
  );
});
