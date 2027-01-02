import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  THREAD_ACCESS_CHANGED_MESSAGE,
  type RuntimeMode,
  type OrchestrationV2Command,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection: { instanceId, model: "gpt-5" },
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("DispatchModeLimit", (it) => {
  it.effect("refuses a limited command on a thread its user raised, and records nothing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      const refused = yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("refuses to fork a source thread its user raised", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sourceThreadId = ThreadId.make("thread:limit-fork-source");
      const targetThreadId = ThreadId.make("thread:limit-fork-target");
      yield* createThread(sourceThreadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-source"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refused = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, sourceThreadId);
      assert.isNull(yield* projections.getThreadShell(targetThreadId));

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-source"),
        threadId: sourceThreadId,
        runtimeMode: "approval-required",
      });
      const retried = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(retried._tag, "OrchestratorDispatchError");
    }),
  );
});

const layerPolicyDatabase = SqlitePersistence.layerMemory;
const layerWithCeiling = Layer.mergeAll(
  layerPolicyDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerPolicyDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "runtime-mode-ceiling" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerPolicyDatabase,
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
        settings: { mcpServers: { locked: true, value: {} } },
      },
    },
  ),
);

const sendMessage = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(`message:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

it.layer(layerTest)("access shown at send", (it) => {
  const accessCases: ReadonlyArray<{
    label: string;
    mode: RuntimeMode;
    expected?: RuntimeMode;
    change?: { requestedMode: RuntimeMode; status: "waiting" | "applying" | "failed" };
    refused?: true;
  }> = [
    { label: "equal", mode: "approval-required", expected: "approval-required" },
    { label: "narrower", mode: "approval-required", expected: "full-access" },
    { label: "older client", mode: "full-access" },
    {
      label: "waiting downgrade",
      mode: "full-access",
      expected: "approval-required",
      change: { requestedMode: "approval-required", status: "waiting" },
    },
    {
      label: "observed waiting upgrade",
      mode: "approval-required",
      expected: "full-access",
      change: { requestedMode: "full-access", status: "waiting" },
    },
    {
      label: "unseen waiting upgrade",
      mode: "approval-required",
      expected: "approval-required",
      change: { requestedMode: "full-access", status: "waiting" },
      refused: true,
    },
    {
      label: "applying upgrade",
      mode: "approval-required",
      expected: "approval-required",
      change: { requestedMode: "full-access", status: "applying" },
      refused: true,
    },
    {
      label: "failed downgrade",
      mode: "full-access",
      expected: "approval-required",
      change: { requestedMode: "approval-required", status: "failed" },
      refused: true,
    },
  ];
  it.effect.each(accessCases)(
    "checks a send against $label",
    ({ label, mode, expected, change, refused }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`thread:access-case:${label}`);
        yield* createThread(threadId);
        if (change?.status === "waiting") {
          yield* orchestrator.dispatch(sendMessage(threadId, `active:${label}`));
        }
        const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:access-case:mode:${label}`),
              type: "thread.runtime-mode-updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...thread,
                runtimeMode: mode,
                ...(change === undefined
                  ? {}
                  : {
                      runtimeModeChange: { ...change, requestId: CommandId.make("mode-change") },
                    }),
              },
            },
          ],
        });
        const result = yield* orchestrator
          .dispatch({
            ...sendMessage(threadId, `access-case:${label}`),
            ...(expected === undefined ? {} : { expectedRuntimeMode: expected }),
          })
          .pipe(Effect.result);
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        if (refused) {
          assert.ok(result._tag === "Failure");
          assert.equal(result.failure.message, THREAD_ACCESS_CHANGED_MESSAGE);
          assert.lengthOf(runs, change?.status === "waiting" ? 1 : 0);
        } else {
          if (result._tag === "Failure") return yield* result.failure;
          assert.lengthOf(runs, change?.status === "waiting" ? 2 : 1);
          if (change?.status === "waiting") assert.equal(runs.at(-1)?.status, "queued");
        }
      }),
  );

  const threadId = ThreadId.make("thread:access-command");
  const runId = RunId.make("run:access-command");
  const target = {
    threadId,
    commandId: CommandId.make("command:access"),
    expectedRuntimeMode: "approval-required",
  } as const;
  const message = { ...sendMessage(threadId, "access-command"), ...target };
  const commandCases: ReadonlyArray<
    readonly [string, Extract<OrchestrationV2Command, { readonly threadId: ThreadId }>]
  > = [
    ["enqueue", { ...message, dispatchMode: { type: "queue_after_active" } }],
    ["steer", { ...message, dispatchMode: { type: "steer_active", targetRunId: runId } }],
    ["restart", { ...message, dispatchMode: { type: "restart_active", targetRunId: runId } }],
    ["guest send", { ...message, guestMessageId: GuestMessageId.make("guest:access") }],
    ["resume", { ...target, type: "queue.resume" }],
    ["start selected", { ...target, type: "queued-run.start", runId }],
    [
      "promote",
      {
        ...target,
        type: "queued-message.promote-to-steer",
        queuedRunId: runId,
        targetRunId: runId,
      },
    ],
  ];
  it.effect.each(commandCases)("refuses stale access before planning %s", ([label, command]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:access-command:${label}`);
      const sink = yield* EventSink.EventSinkV2;
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`raise:access-command:${label}`),
        threadId,
        runtimeMode: "full-access",
      });
      const before = yield* sink.latestSequence({ threadId });
      const error = yield* orchestrator
        .dispatch({ ...command, threadId, commandId: CommandId.make(`access:${label}`) })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorCommandRejectedError");
      assert.equal(error.message, THREAD_ACCESS_CHANGED_MESSAGE);
      assert.equal(yield* sink.latestSequence({ threadId }), before);
    }),
  );

  it.effect("rejects a stale send before starting queued work and replays the rejection", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:stale-send");
      yield* createThread(threadId);
      yield* orchestrator.dispatch(sendMessage(threadId, "running-before-stale-send"));
      yield* orchestrator.dispatch({
        ...sendMessage(threadId, "queued-before-stale-send"),
        dispatchMode: { type: "queue_after_active" },
      });
      const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const [running] = runs;
      const occurredAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:stale-send:raise"),
            type: "thread.runtime-mode-updated",
            threadId,
            occurredAt,
            payload: { ...thread, runtimeMode: "full-access" },
          },
          {
            id: EventId.make("event:stale-send:complete"),
            type: "run.updated",
            threadId,
            runId: running!.id,
            providerInstanceId: running!.providerInstanceId,
            occurredAt,
            payload: { ...running!, status: "completed" },
          },
        ],
      });
      const command = {
        ...sendMessage(threadId, "stale-send"),
        expectedRuntimeMode: "approval-required" as const,
      };
      const before = yield* sink.latestSequence({ threadId });
      const rejected = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorCommandRejectedError");
      assert.equal(yield* sink.latestSequence({ threadId }), before);

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:stale-send"),
        threadId,
        runtimeMode: "approval-required",
      });
      const replay = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.equal(replay._tag, "OrchestratorCommandPreviouslyRejectedError");
    }),
  );
});

/** A thread that ran in full access before the policy arrived, as an import or an older build leaves it. */
const raiseBehindPolicy = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(threadId);
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:raise-behind-policy:${threadId}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
  });

it.layer(layerWithCeiling)("runtime mode ceiling", (it) => {
  it.effect("refuses the user's own thread and mode changes above the ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      const create = {
        type: "thread.create",
        commandId: CommandId.make("create:ceiling-user:full"),
        threadId,
        projectId: ProjectId.make("project:dispatch-mode-limit"),
        title: "Full",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const refusedCreate = yield* orchestrator.dispatch(create).pipe(Effect.flip);
      assert.ok(refusedCreate._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refusedCreate.refused, "mode");
      assert.equal(refusedCreate.message, "Example Corp limits threads to Auto-accept edits.");
      assert.isNull(yield* projections.getThreadShell(threadId));

      yield* createThread(threadId);
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-user"),
          threadId,
          runtimeMode: "auto",
        })
        .pipe(Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-to-ceiling:ceiling-user"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
      yield* projections.apply({
        id: EventId.make("ceiling:pending-mode"),
        type: "thread.runtime-mode-updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...(yield* projections.getThread(threadId)),
          runtimeModeChange: {
            requestId: CommandId.make("pending:ceiling"),
            requestedMode: "approval-required",
            status: "waiting",
          },
        },
      });
      const pendingRaise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("pending:raise-above-ceiling"),
          threadId,
          runtimeMode: "full-access",
          apply: "when-idle",
        })
        .pipe(Effect.flip);
      assert.equal(pendingRaise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(
        (yield* projections.getThread(threadId)).runtimeModeChange?.requestId,
        "pending:ceiling",
      );
    }),
  );

  it.effect("narrows an MCP caller's limit to the ceiling inside the lock", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-mcp");
      yield* createThread(threadId);
      const fullAccessCaller = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-mcp"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");

      const raisedThreadId = ThreadId.make("thread:ceiling-mcp-raised");
      yield* raiseBehindPolicy(raisedThreadId);
      const rename = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:ceiling-mcp"),
          threadId: raisedThreadId,
          title: "After",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(rename._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(raisedThreadId))?.title, "Before");
    }),
  );

  it.effect("refuses turns on a thread above the ceiling until its mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-raised");
      yield* raiseBehindPolicy(threadId);

      const refused = yield* orchestrator
        .dispatch(sendMessage(threadId, "first"))
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refused.refused, "turn");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The user's own housekeeping and the way back down stay open.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:ceiling-raised"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-raised"),
        threadId,
        runtimeMode: "approval-required",
      });
      // Refusals record no receipt, so the same command goes through once the mode is lowered.
      yield* orchestrator.dispatch(sendMessage(threadId, "first"));
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("starts a queue that waited above the ceiling once the mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:ceiling-queue");
      yield* createThread(threadId);
      yield* orchestrator.dispatch(sendMessage(threadId, "running"));
      yield* orchestrator.dispatch({
        ...sendMessage(threadId, "waiting"),
        dispatchMode: { type: "queue_after_active" },
      });
      // The policy arrives with the thread above it and its first run ending.
      const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const [running, waiting] = runs;
      const occurredAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:ceiling-queue:raise"),
            type: "thread.runtime-mode-updated",
            threadId,
            occurredAt,
            payload: { ...thread, runtimeMode: "full-access" },
          },
          {
            id: EventId.make("event:ceiling-queue:complete"),
            type: "run.updated",
            threadId,
            runId: running!.id,
            providerInstanceId: running!.providerInstanceId,
            occurredAt,
            payload: { ...running!, status: "completed" },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-queue"),
        threadId,
        runtimeMode: "approval-required",
      });
      const started = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === waiting!.id,
      );
      assert.notEqual(started?.status, "queued");
    }),
  );
});

it.layer(layerWithCeiling)("managed MCP servers", (it) => {
  it.effect("refuses a thread switch for servers the policy locks, and still switches skills", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:managed-mcp");
      yield* createThread(threadId);
      const set = (
        id: string,
        change:
          | { toolOverrides: ThreadToolOverrides }
          | { toolOverridesPatch: { mcpServers: Record<string, boolean | null> } },
      ) =>
        orchestrator.dispatch({
          type: "thread.tool-overrides.set",
          commandId: CommandId.make(`managed-mcp:${id}`),
          threadId,
          ...change,
        });
      for (const [id, change] of [
        ["replace", { toolOverrides: { mcpServers: { docs: false } } }],
        ["patch", { toolOverridesPatch: { mcpServers: { docs: false } } }],
      ] as const) {
        const refused = yield* set(id, change).pipe(Effect.flip);
        assert.include(String(refused.cause), "Example Corp");
      }
      yield* set("skills", { toolOverrides: { skills: { review: false } } });
      assert.deepEqual((yield* projections.getThreadShell(threadId))?.toolOverrides, {
        skills: { review: false },
      });
    }),
  );
});
