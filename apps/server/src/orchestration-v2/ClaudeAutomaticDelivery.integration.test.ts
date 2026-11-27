import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type RunId,
  ScheduledTaskUpsertInput,
  SecretProviderId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

const ClaudeTestNodeServicesLayer = Layer.mergeAll(
  Layer.effect(
    HostProcess.HomeDirectory,
    FileSystem.FileSystem.use((fileSystem) =>
      fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-test-home-" }),
    ).pipe(Effect.orDie),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(NodeServices.layer));

const sessionId = "automatic-delivery-session";
const settings = Schema.decodeSync(ClaudeSettings)({});
const decodeScheduledTask = Schema.decodeEffect(ScheduledTaskUpsertInput);
const refusal =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const statusIds = ["status-1", "status-2", "status-3", "status-4"];
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};

function frame(value: unknown): SDKMessage {
  return value as SDKMessage;
}

const batch = frame({
  type: "assistant",
  uuid: "batch",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    id: "tool-batch",
    role: "assistant",
    type: "message",
    model: modelSelection.model,
    content: [
      { type: "tool_use", id: "build", name: "Bash", input: { command: "make" } },
      ...statusIds.map((id) => ({
        type: "tool_use",
        id,
        name: "mcp__t3-code__task_status",
        input: { taskId: id },
      })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

const toolResult = (id: string, cancelled: boolean) =>
  frame({
    type: "user",
    uuid: `result-${id}`,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: cancelled,
          content: cancelled ? refusal : id === "build" ? "build OK" : "Task completed normally",
        },
      ],
    },
    ...(cancelled ? { tool_result_meta: [{ id, non_execution_kind: "cancelled" }] } : {}),
  });

const result = (uuid: string, aborted: boolean) =>
  frame({
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: aborted ? "aborted_tools" : "completed",
    permission_denials: [],
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  });

const deliveries = [
  "child completion",
  "scheduled message",
  "user steering",
  "promoted queued message",
] as const;

it.effect.each(deliveries)(
  "delivers %s without Claude cancelling the pending tool calls in its batch",
  (delivery) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("claude-automatic-delivery");
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const offers: SDKUserMessage[] = [];
      const nativeQueue: SDKUserMessage[] = [];
      // @effect-diagnostics-next-line abortControllerInEffect:off - The fake SDK interrupts its batch independently of the test fiber.
      const batchAbort = new AbortController();
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: modelSelection.instanceId,
        settings,
        environment: {},
        attachmentsDir: cwd,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed(sessionId),
          open: () =>
            Effect.succeed({
              messages: Stream.fromQueue(sdkMessages),
              offer: (message) =>
                Effect.sync(() => {
                  offers.push(message);
                  nativeQueue.push(message);
                  // Claude Code 2.1.289 aborts on now-priority commands even while Bash blocks reads.
                  if (nativeQueue.some((command) => command.priority === "now")) {
                    batchAbort.abort({ kind: "interrupt" });
                  }
                }),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              readMcpResource: () => Effect.die("unexpected MCP resource read"),
              callMcpTool: () => Effect.die("unexpected MCP tool call"),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              listPermissionRules: Effect.die("unexpected permission rules read"),
              stopTask: () => Effect.void,
              interrupt: Effect.die("automatic delivery must never interrupt"),
              close: Effect.void,
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
          assertComplete: Effect.void,
        },
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:automatic-delivery");
        const projectId = ProjectId.make("project:automatic-delivery");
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
          projectId,
          title: "Automatic delivery",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("first"),
          text: "Build and check all four tasks.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const pending = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.nativeItemRef?.nativeId === "status-4",
        );
        yield* Queue.offer(sdkMessages, batch);
        yield* Fiber.join(pending);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(before.turnItems.filter((item) => item.status === "running").length, 5);
        const parent = before.runs[0]!;
        if (parent.rootNodeId === null) return yield* Effect.die("parent has no root node");
        const messageId = MessageId.make("automatic-notice");
        if (delivery === "child completion") {
          const taskId = NodeId.make("completed-child");
          const now = yield* DateTime.now;
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              {
                id: EventId.make("cohort"),
                type: "run.updated",
                threadId,
                runId: parent.id,
                occurredAt: now,
                payload: {
                  ...parent,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: { generation: 1, messageId, taskIds: [taskId] },
                  },
                },
              },
              {
                id: EventId.make("child"),
                type: "subagent.updated",
                threadId,
                runId: parent.id,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId,
                  runId: parent.id,
                  parentNodeId: parent.rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Background work",
                  title: "Child",
                  model: null,
                  completionWake: "always",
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
          const command = {
            type: "message.dispatch" as const,
            commandId: CommandId.make("completion"),
            threadId,
            messageId,
            text: "Child completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" as const },
            createdBy: "agent" as const,
            creationSource: "server" as const,
            delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
          };
          yield* orchestrator.dispatch(command);
          yield* orchestrator.dispatch(command);
          yield* orchestrator.recoverDelegatedTasks;
        } else if (delivery === "scheduled message") {
          yield* Effect.gen(function* () {
            const service = yield* ScheduledTaskService.ScheduledTaskService;
            const { task } = yield* service.upsert(
              yield* decodeScheduledTask({
                title: "Status check",
                prompt: "Check the four tasks.",
                enabled: true,
                schedule: { type: "interval", everyMs: 60_000 },
                projectId,
                threadId,
                workspaceStrategy: { type: "root" },
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            );
            const ran = yield* service.runNow({ id: task.id });
            assert.equal(ran.task.lastRunStatus, "succeeded");
          }).pipe(
            Effect.provide(
              ScheduledTaskService.layer.pipe(
                Layer.provide(ThreadManagementService.layer),
                Layer.provide(ServerSettings.layerTest()),
                Layer.provide(
                  Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
                    ensureTranscript: () =>
                      Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
                  }),
                ),
                Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
                Layer.provide(ManagedPolicy.layerTest()),
                Layer.provide(
                  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                    namedProjectsRoot: "/projects",
                    isScratchProject: () => Effect.succeed(false),
                  }),
                ),
                Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
                Layer.provide(
                  CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
                ),
                Layer.provide(
                  Layer.mergeAll(NodeCrypto.layer, Scheduler.layer, SqlitePersistence.layerMemory),
                ),
              ),
            ),
          );
        } else if (delivery === "user steering") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId,
            text: "Change direction now.",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: parent.id },
            createdBy: "user",
            creationSource: "web",
          });
        } else {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("queue"),
            threadId,
            messageId,
            text: "Change direction now.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote"),
            threadId,
            queuedRunId: queuedRun.id,
            targetRunId: parent.id,
          });
          const promoted = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(promoted.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
          assert.equal(
            promoted.messages.find((message) => message.id === messageId)?.runId,
            parent.id,
          );
          const steer = promoted.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          );
          assert.ok(steer?.type === "user_message");
          assert.equal(steer.inputIntent, "promoted_queued_to_steer");
        }
        yield* worker.drain();
        const queuesBehindActiveTurn = delivery === "scheduled message";
        assert.equal(batchAbort.signal.aborted, false);
        assert.lengthOf(offers, queuesBehindActiveTurn ? 1 : 2);
        if (!queuesBehindActiveTurn) assert.equal(offers[1]?.priority, "next");
        const finished = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parent.id &&
            event.payload.status === "waiting",
        );
        yield* Queue.offer(sdkMessages, toolResult("build", false));
        for (const id of statusIds)
          yield* Queue.offer(sdkMessages, toolResult(id, batchAbort.signal.aborted));
        yield* Queue.offer(
          sdkMessages,
          delivery === "child completion"
            ? frame({ ...result("completed", false), user_message_uuid: offers[1]!.uuid })
            : result("completed", false),
        );
        yield* Fiber.join(finished);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        if (queuesBehindActiveTurn) {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
          const noticeFinished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === queued.id &&
              event.payload.status === "waiting",
          );
          yield* Queue.offer(sdkMessages, result("notice-completed", false));
          yield* Fiber.join(noticeFinished);
          yield* worker.drain();
        }
        const after = yield* orchestrator.getThreadProjection(threadId);
        const reads = after.turnItems.filter((item) =>
          statusIds.includes(item.nativeItemRef?.nativeId ?? ""),
        );
        assert.equal(reads.length, 4);
        for (const read of reads) {
          assert.equal(read.status, "completed");
          assert.equal(read.toolNonExecutionKind, undefined);
          assert.equal(read.type === "dynamic_tool" && read.output === refusal, false);
        }
        assert.lengthOf(offers, 2);
        assert.equal(offers.filter((offer) => offer.priority === "now").length, 0);
        if (delivery === "child completion") {
          assert.lengthOf(after.runs, 1);
          assert.deepEqual(
            after.messages
              .filter((message) => message.id === messageId)
              .map((message) => message.runId),
            [parent.id],
          );
          assert.equal(after.subagents[0]?.completionDelivery?.state, "delivered");
        } else if (queuesBehindActiveTurn) {
          assert.lengthOf(after.runs, 2);
          assert.equal(
            after.messages.filter((message) => message.scheduledTaskId !== undefined).length,
            1,
          );
        }
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(offers.length, 2);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-automatic-delivery" },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          ClaudeTestNodeServicesLayer,
          NodeCrypto.layer,
        ),
      ),
    ),
);

it.effect("applies an effort change to the running Claude query without waiting for a turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-live-effort");
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const flagSettings: unknown[] = [];
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(sdkMessages),
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: (flags) =>
              Effect.sync(() => {
                flagSettings.push(flags);
              }),
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.die("an effort change must not interrupt the turn"),
            close: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:live-effort");
      const high = { ...modelSelection, options: [{ id: "effort", value: "high" }] };
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:live-effort"),
        title: "Live effort",
        modelSelection: high,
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
        messageId: MessageId.make("first"),
        text: "Keep working.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.deepEqual(flagSettings, []);

      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("medium"),
        threadId,
        modelSelection: { ...modelSelection, options: [{ id: "effort", value: "medium" }] },
      });
      yield* worker.drain();

      assert.deepEqual(flagSettings, [{ effortLevel: "medium", fastMode: null, ultracode: null }]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-live-effort" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        ClaudeTestNodeServicesLayer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

const renamedClaudeSessionTitles = (options: { readonly renameDuringStartup: boolean }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-live-rename");
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const renames: string[] = [];
    const startupEntered = yield* Deferred.make<void>();
    const startupReleased = yield* Deferred.make<void>();
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(sdkMessages),
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            renameSession: (title) =>
              Effect.sync(() => {
                renames.push(title);
              }),
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.die("a rename must not interrupt the turn"),
            close: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
        assertComplete: Effect.void,
      },
    });
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:live-rename");
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:live-rename"),
        title: "Seed title",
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
        messageId: MessageId.make("first"),
        text: "Keep working.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const rename = orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "Renamed title",
      });
      if (options.renameDuringStartup) {
        const starting = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(startupEntered);
        yield* rename;
        yield* Deferred.succeed(startupReleased, undefined);
        yield* Fiber.join(starting);
        yield* Fiber.join(running);
      } else {
        yield* worker.drain();
        yield* Fiber.join(running);
        assert.deepEqual(renames, []);
        yield* rename;
      }
      yield* worker.drain();
      return renames;
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-live-rename" },
          ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              options.renameDuringStartup
                ? Deferred.succeed(startupEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(startupReleased)),
                    Effect.andThen(adapter.openSession(input)),
                  )
                : adapter.openSession(input),
          }),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        ClaudeTestNodeServicesLayer,
        NodeCrypto.layer,
      ),
    ),
  );

it.effect("renames the running Claude session when the thread is renamed mid-turn", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* renamedClaudeSessionTitles({ renameDuringStartup: false }), [
      "Renamed title",
    ]);
  }),
);

it.effect("renames the Claude session when the thread is renamed while it starts", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* renamedClaudeSessionTitles({ renameDuringStartup: true }), [
      "Renamed title",
    ]);
  }),
);

const backgroundTaskStarted = (taskId: string) =>
  frame({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: `tool-${taskId}`,
    description: "Background build",
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: `started-${taskId}`,
    session_id: sessionId,
  });

const backgroundTaskNotification = (taskId: string) =>
  frame({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    tool_use_id: `tool-${taskId}`,
    status: "completed",
    output_file: `/tmp/claude-replay/tasks/${taskId}.output`,
    summary: `Background build ${taskId} completed`,
    uuid: `notification-${taskId}`,
    session_id: sessionId,
  });

const wakeAssistant = (uuid: string) =>
  frame({
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      id: `msg-${uuid}`,
      role: "assistant",
      type: "message",
      model: modelSelection.model,
      content: [{ type: "text", text: `Background build finished (${uuid}).` }],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const instanceChanges = [
  "instance rename during wake",
  "instance rename during a queued goal-shaped wake",
  "secret refresh during wake",
  "instance disabled during wake",
  "instance removed during wake",
  "instance driver changed during wake",
  "instance driver changed before reconcile",
  "instance rename before start",
  "instance rename before queued wake promotion",
] as const;

const continuationScenarios = [
  "same selection",
  ...instanceChanges,
  "changed selection",
  "released session",
  "released before start",
  "replaced before start",
  "disabled before start",
  "queued pick",
] as const;

const defaultWakeSelection = modelSelection;

const laterClaudeWake = (
  scenario:
    | (typeof continuationScenarios)[number]
    | "instance rename during subagent wake"
    | "dispatch failure"
    | "selected provider host unavailable",
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-cancelled-continuation");
    const modelSelection =
      scenario === "instance removed during wake"
        ? { ...defaultWakeSelection, instanceId: ProviderInstanceId.make("fixture-claude") }
        : defaultWakeSelection;
    const delegatedWake = scenario === "instance rename during subagent wake";
    const changesInstance = delegatedWake || instanceChanges.some((change) => change === scenario);
    const goalWake = scenario === "instance rename during a queued goal-shaped wake";
    const hostUnavailable = scenario === "selected provider host unavailable";
    const hostSelection = { instanceId: ProviderInstanceId.make("held-pi"), model: "fixture" };
    const hostDriver = ProviderDriverKind.make("piDurable");
    const entry = { driver: ProviderDriverKind.make("claudeAgent"), enabled: true };
    const serverSettingsLayer = ServerSettings.layerTest({
      responseStreamingMode: "turn",
      ...(changesInstance ? { providerInstances: { [modelSelection.instanceId]: entry } } : {}),
      ...(hostUnavailable
        ? {
            providerInstances: {
              [hostSelection.instanceId]: { driver: hostDriver, enabled: true },
            },
          }
        : {}),
    }).pipe(Layer.orDie);
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const processed = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
    const offerAndWait = Effect.fnUntraced(function* (message: SDKMessage) {
      const done = yield* Deferred.make<void>();
      processed.set(message, done);
      yield* Queue.offer(sdkMessages, message);
      yield* Deferred.await(done);
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const continuations: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
    const opened: ProviderAdapter.ProviderAdapterV2OpenSessionInput[] = [];
    const selectedTurns: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const selectedDriver = ProviderDriverKind.make("codex");
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const selectedNativeThreadId = "native-thread:selected-codex";
    const accepted = yield* Queue.unbounded<void>();
    const failedDispatchCleanup = yield* Deferred.make<"ended" | "cleared">();
    const heldWake = yield* Deferred.make<Effect.Effect<void>>();
    const services =
      yield* Effect.context<
        Effect.Services<ReturnType<typeof ClaudeAdapterV2.makeClaudeAdapterV2>>
      >();
    const replacementStarted = yield* Deferred.make<void>();
    const releaseReplacement = yield* Deferred.make<void>();
    const changeInstance = yield* Deferred.make<Effect.Effect<void>>();
    const readRegisteredInstance = yield* Deferred.make<Effect.Effect<unknown>>();
    const secret = { provider: SecretProviderId.make("fixture"), reference: "reference" };
    let fixtureSecret = "before";
    const adapters = ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem,
          path,
          random,
          idAllocator,
          continuationRequests: {
            offer: (request) => {
              continuations.push(request);
              if (scenario === "released session" && continuations.length === 2) {
                return Deferred.succeed(heldWake, requests.offer(request)).pipe(Effect.asVoid);
              }
              if (scenario === "dispatch failure" && continuations.length === 2) {
                return requests.offer({
                  ...request,
                  dispatchIfCurrent: () => Effect.die("fixture dispatch failure"),
                  onRunEndedWithoutStarting: () =>
                    Deferred.succeed(failedDispatchCleanup, "ended").pipe(Effect.asVoid),
                  clearIfCurrent: () =>
                    Deferred.succeed(failedDispatchCleanup, "cleared").pipe(Effect.asVoid),
                });
              }
              return requests.offer({
                ...request,
                ...(goalWake && continuations.length === 2 ? { detail: "/goal" } : {}),
                dispatchIfCurrent: (dispatch) =>
                  Effect.asSome(dispatch).pipe(Effect.ensuring(Queue.offer(accepted, undefined))),
              });
            },
          },
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: () =>
              Effect.succeed({
                // Resolve each frame's Deferred once the adapter pulls the next one.
                messages: Stream.fromQueue(sdkMessages).pipe(
                  Stream.flatMap((message) =>
                    Stream.make(message).pipe(
                      Stream.concat(
                        Stream.fromEffect(
                          Effect.suspend(() => {
                            const done = processed.get(message);
                            return done === undefined
                              ? Effect.void
                              : Deferred.succeed(done, undefined);
                          }),
                        ).pipe(Stream.drain),
                      ),
                    ),
                  ),
                ),
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
            assertComplete: Effect.void,
          },
        }).pipe(Effect.provideContext(services));
        return [
          {
            ...adapter,
            openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
              Effect.sync(() => opened.push(input)).pipe(
                Effect.andThen(adapter.openSession(input)),
              ),
          },
          {
            instanceId: selection.instanceId,
            driver: selectedDriver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                return {
                  instanceId: selection.instanceId,
                  driver: selectedDriver,
                  providerSessionId: input.providerSessionId,
                  providerSession: {
                    id: input.providerSessionId,
                    driver: selectedDriver,
                    providerInstanceId: selection.instanceId,
                    status: "ready",
                    cwd,
                    model: selection.model,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.never,
                  ensureThread: ({ existingProviderThread }) =>
                    delegatedWake && existingProviderThread !== undefined
                      ? Effect.succeed({
                          ...existingProviderThread,
                          nativeThreadRef: {
                            driver: selectedDriver,
                            nativeId: selectedNativeThreadId,
                            strength: "strong",
                          },
                        })
                      : Effect.die("expected the selected native thread"),
                  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                  startTurn: (turn) =>
                    Effect.sync(() => selectedTurns.push(turn)).pipe(Effect.asVoid),
                  steerTurn: () => Effect.die("unexpected steer"),
                  interruptTurn: () => Effect.die("unexpected interrupt"),
                  respondToRuntimeRequest: () => Effect.die("unexpected runtime request"),
                  readThreadSnapshot: () => Effect.die("unexpected snapshot"),
                  rollbackThread: () => Effect.die("unexpected rollback"),
                  forkThread: () => Effect.die("unexpected fork"),
                } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
              }),
          },
        ];
      }),
    );
    const registry = changesInstance
      ? ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
          Layer.provide(
            Layer.effect(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              Effect.gen(function* () {
                const fixtureAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
                const serverSettings = yield* ServerSettings.ServerSettingsService;
                const adapter = yield* fixtureAdapters
                  .get(modelSelection.instanceId)
                  .pipe(Effect.orDie);
                const alternate = yield* fixtureAdapters
                  .get(selection.instanceId)
                  .pipe(Effect.orDie);
                const makeDriver = (adapter: ProviderAdapter.ProviderAdapterV2["Service"]) => ({
                  driverKind: adapter.driver,
                  metadata: { displayName: adapter.driver },
                  configSchema: Schema.Struct({}),
                  defaultConfig: () => ({}),
                  create: (input: ProviderDriverCreateInput<unknown>) =>
                    Effect.gen(function* () {
                      if (
                        input.displayName === "Rebuilding" ||
                        input.environment.some(({ value }) => value === "after")
                      ) {
                        yield* Deferred.succeed(replacementStarted, undefined);
                        yield* Deferred.await(releaseReplacement);
                      }
                      const snapshot = yield* buildUnavailableProviderSnapshot({
                        driverKind: adapter.driver,
                        instanceId: input.instanceId,
                        reason: "Replay fixture",
                      });
                      return {
                        instanceId: input.instanceId,
                        driverKind: adapter.driver,
                        continuationIdentity: defaultProviderContinuationIdentity({
                          driverKind: adapter.driver,
                          instanceId: input.instanceId,
                        }),
                        displayName: input.displayName,
                        enabled: input.enabled,
                        snapshot: {
                          getSnapshot: Effect.succeed(snapshot),
                          refresh: Effect.succeed(snapshot),
                          streamChanges: Stream.empty,
                          resolveMaintenance: () => Effect.die("unexpected maintenance"),
                          applyUsageLimits: () => Effect.void,
                        },
                        orchestrationAdapter: { ...adapter, instanceId: input.instanceId },
                        textGeneration: {} as never,
                      };
                    }),
                });
                const id = adapter.instanceId;
                const parentConfig = delegatedWake
                  ? { [alternate.instanceId]: { driver: alternate.driver, enabled: true } }
                  : {};
                const { registry, mutator } =
                  yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
                    configMap: { ...parentConfig, [id]: entry },
                    drivers: [makeDriver(adapter), makeDriver(alternate)],
                  });
                if (scenario === "secret refresh during wake") {
                  yield* mutator.reconcile({
                    [id]: {
                      ...entry,
                      environment: [
                        {
                          name: ProviderInstanceEnvironmentVariableName.make("FIXTURE_SECRET"),
                          value: secret,
                          sensitive: true,
                        },
                      ],
                    },
                  });
                }
                yield* Deferred.succeed(readRegisteredInstance, registry.getInstance(id));
                yield* Deferred.succeed(
                  changeInstance,
                  Effect.gen(function* () {
                    if (scenario === "secret refresh during wake") {
                      fixtureSecret = "after";
                      return yield* mutator.reloadSecrets(id);
                    }
                    if (scenario === "instance removed during wake") {
                      yield* serverSettings
                        .updateProviderInstance({ operation: "remove", instanceId: id })
                        .pipe(Effect.orDie);
                      return yield* mutator.reconcile({});
                    }
                    const changed = {
                      driver:
                        scenario === "instance driver changed during wake" ||
                        scenario === "instance driver changed before reconcile"
                          ? alternate.driver
                          : entry.driver,
                      enabled: scenario !== "instance disabled during wake",
                      displayName: "Rebuilding",
                    };
                    yield* serverSettings
                      .updateProviderInstance({
                        operation: "upsert",
                        instanceId: id,
                        instance: changed,
                      })
                      .pipe(Effect.orDie);
                    if (scenario !== "instance driver changed before reconcile")
                      yield* mutator.reconcile({ ...parentConfig, [id]: changed });
                  }),
                );
                return registry;
              }),
            ).pipe(
              Layer.provide(Layer.merge(adapters, serverSettingsLayer)),
              Layer.provide(
                Layer.mock(SecretResolver.SecretResolver)({
                  read: (refs) => Effect.sync(() => refs.map(() => fixtureSecret)),
                  invalidate: () => Effect.void,
                }),
              ),
            ),
          ),
          Layer.provide(ModelManifest.layerTest),
        )
      : adapters;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentThreadId = ThreadId.make("thread:cancelled-continuation");
      const delegationId = CommandId.make("delegate");
      const threadId = delegatedWake
        ? idAllocator.derive.delegatedTaskThread({ commandId: delegationId })
        : parentThreadId;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const runUpdated = (messageId: string, status: string) =>
        watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === messageId &&
            event.payload.status === status,
        );
      const dispatchMessage = (id: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: "Run the build in the background.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      // Keep the background task in the session after the turn settles.
      const turnWithBackgroundTask = Effect.fnUntraced(function* (
        id: string,
        taskId: string,
        dispatch: ReturnType<typeof dispatchMessage>,
      ) {
        const running = yield* runUpdated(id, "running");
        yield* dispatch;
        yield* worker.drain();
        yield* Fiber.join(running);
        const waiting = yield* runUpdated(id, "waiting");
        yield* Queue.offer(sdkMessages, backgroundTaskStarted(taskId));
        if (scenario === "changed selection" && id === "second") {
          yield* Queue.offer(sdkMessages, backgroundTaskStarted("still-running"));
        }
        yield* Queue.offer(sdkMessages, result(`result-${id}`, false));
        yield* Fiber.join(waiting);
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:cancelled-continuation"),
        title: "Cancelled continuation",
        modelSelection: delegatedWake ? selection : modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const beginRebuild = Effect.fnUntraced(function* () {
        const rebuild = yield* (yield* Deferred.await(changeInstance)).pipe(Effect.forkScoped);
        yield* Deferred.await(replacementStarted);
        assert.isUndefined(yield* yield* Deferred.await(readRegisteredInstance));
        return rebuild;
      });
      const finishRebuild = Effect.fnUntraced(function* (rebuild: Fiber.Fiber<void>) {
        yield* Deferred.succeed(releaseReplacement, undefined);
        yield* Fiber.join(rebuild);
      });

      if (delegatedWake) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("parent-message"),
          threadId: parentThreadId,
          messageId: MessageId.make("parent-message"),
          text: "Delegate the build.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        assert.isNotNull(parentRun.rootNodeId);
        const childMessage = idAllocator.derive.delegatedTaskMessage({ commandId: delegationId });
        yield* turnWithBackgroundTask(
          childMessage,
          "child-build",
          orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: delegationId,
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Run the build in the background.",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "settled_only",
            createdBy: "agent",
            creationSource: "mcp",
          }),
        );
        yield* worker.drain();
        const before = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.lengthOf(before.subagents, 1);
        assert.equal(before.subagents[0]?.status, "completed");

        const rebuild = yield* beginRebuild();
        yield* offerAndWait(backgroundTaskNotification("child-build"));
        yield* offerAndWait(wakeAssistant("child-wake"));
        yield* Queue.take(accepted);

        const child = yield* orchestrator.getThreadProjection(threadId);
        const wakeRun = child.runs.find((run) => run.providerContinuation !== undefined);
        assert.isDefined(wakeRun, "the child wake must be admitted during the rebuild");
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const followup = parent.subagents.find((task) => task.id === wakeRun?.delegatedTaskId);
        assert.equal(followup?.childThreadId, threadId);
        assert.equal(followup?.driver, ClaudeAdapterV2.CLAUDE_PROVIDER);
        assert.equal(parent.nodes.find((node) => node.id === followup?.id)?.kind, "subagent");
        yield* finishRebuild(rebuild);
        return;
      }

      // The first run is still finalizing when its background task wakes Claude.
      yield* turnWithBackgroundTask("first", "build-1", dispatchMessage("first"));
      const queued = yield* watch(
        (event) => event.type === "run.created" && event.payload.status === "queued",
      );
      yield* offerAndWait(backgroundTaskNotification("build-1"));
      yield* offerAndWait(wakeAssistant("wake-1"));
      yield* Queue.take(accepted);
      yield* Fiber.join(queued);
      assert.lengthOf(continuations, 1);
      const continuationRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      );
      assert.ok(continuationRun !== undefined);
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: continuationRun.id,
      });
      yield* offerAndWait(result("wake-1-result", false));
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      const idle = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(idle.runs.find((run) => run.id === continuationRun.id)?.status, "cancelled");
      assert.isFalse(idle.runs.some((run) => run.status === "queued"));

      yield* turnWithBackgroundTask("second", "build-2", dispatchMessage("second"));
      const queuedDuringRebuild =
        goalWake || scenario === "instance rename before queued wake promotion";
      if (scenario !== "queued pick" && !queuedDuringRebuild) yield* worker.drain();
      const switchSelection =
        scenario === "changed selection" ||
        scenario === "released session" ||
        scenario === "queued pick";
      const selected = hostUnavailable
        ? hostSelection
        : switchSelection
          ? selection
          : modelSelection;
      const selectedProviderThreadId = ProviderThreadId.make("pt:selected-codex");
      const sink = yield* EventSink.EventSinkV2;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const sourceRun = before.runs.find((run) => run.userMessageId === "second")!;
      const source = before.providerThreads.find(
        (thread) => thread.id === sourceRun.providerThreadId,
      )!;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const openedBeforeWake = opened.length;
      if (scenario === "changed selection" || scenario === "released session" || hostUnavailable) {
        // A queued user turn can leave the busy Claude session live while switching providers.
        yield* sink.write({
          events: [
            {
              id: EventId.make("switch-selection"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...before.thread,
                providerInstanceId: selected.instanceId,
                modelSelection: selected,
                activeProviderThreadId: selectedProviderThreadId,
              },
            },
            {
              id: EventId.make("selected-provider-thread"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...source,
                id: selectedProviderThreadId,
                driver: hostUnavailable ? hostDriver : selectedDriver,
                providerInstanceId: selected.instanceId,
                providerSessionId: ProviderSessionId.make("session:selected-codex"),
                nativeThreadRef: {
                  driver: hostUnavailable ? hostDriver : selectedDriver,
                  nativeId: selectedNativeThreadId,
                  strength: "strong",
                },
              },
            },
          ],
        });
      }
      if (hostUnavailable) yield* sink.holdProviderHostQueue(hostSelection.instanceId);
      const queueUserMessage = (id: string, modelSelection?: typeof selection) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      if (scenario === "queued pick") yield* queueUserMessage("queued-pick", selection);
      // The second user run has completed, so this continuation starts without queueing.
      const isContinuationRun = (event: OrchestrationV2DomainEvent, type: string, status: string) =>
        (event.type === "run.created" || event.type === "run.updated") &&
        event.type === type &&
        event.payload.status === status &&
        event.payload.userMessageId !== MessageId.make("first") &&
        event.payload.userMessageId !== MessageId.make("second");
      let rebuild: Fiber.Fiber<void> | undefined;
      if (changesInstance && scenario !== "instance rename before start") {
        if (
          scenario === "instance removed during wake" ||
          scenario === "instance driver changed before reconcile"
        ) {
          yield* yield* Deferred.await(changeInstance);
        } else {
          rebuild = yield* beginRebuild();
        }
      }
      yield* offerAndWait(backgroundTaskNotification("build-2"));
      yield* offerAndWait(wakeAssistant("wake-2"));
      if (scenario === "dispatch failure") {
        assert.equal(yield* Deferred.await(failedDispatchCleanup), "ended");
        return;
      }
      if (scenario === "released session") {
        const forward = yield* Deferred.await(heldWake);
        const request = continuations[1]!;
        assert.isDefined(request.notification);
        yield* sessions.close(source.providerSessionId!);
        const recorded = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "notification" &&
            event.payload.summary === request.notification?.summary,
        );
        yield* forward;
        yield* Fiber.join(recorded);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, before.runs.length);
        assert.deepEqual(after.thread.modelSelection, selected);
        assert.isTrue(
          after.visibleTurnItems.some(
            ({ item }) =>
              item.type === "notification" &&
              item.runId === sourceRun.id &&
              item.providerThreadId === source.id &&
              item.summary === request.notification?.summary,
          ),
        );
        return;
      }
      yield* Queue.take(accepted);
      assert.lengthOf(
        continuations,
        2,
        "the wake after a cancelled queued continuation must offer a new continuation",
      );
      if (hostUnavailable) {
        yield* orchestrator.resumeQueuedRuns;
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          runs.find((run) => run.providerContinuation !== undefined && run.status !== "cancelled")
            ?.status,
          "queued",
        );
        return;
      }
      if (
        scenario === "instance disabled during wake" ||
        scenario === "instance removed during wake" ||
        scenario === "instance driver changed during wake" ||
        scenario === "instance driver changed before reconcile"
      ) {
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, before.runs.length);
        assert.isTrue(
          after.visibleTurnItems.some(
            ({ item }) =>
              item.type === "notification" &&
              item.providerThreadId === source.id &&
              item.runId === sourceRun.id &&
              item.summary === continuations[1]?.notification?.summary,
          ),
        );
        if (rebuild !== undefined) yield* finishRebuild(rebuild);
        return;
      }
      if (scenario === "queued pick") {
        yield* queueUserMessage("following-message");
        const queued = yield* orchestrator.getThreadProjection(threadId);
        const pick = queued.runs.find((run) => run.userMessageId === "queued-pick")!;
        const followup = queued.runs.find((run) => run.userMessageId === "following-message")!;
        const wake = queued.runs.find(
          (run) => run.status === "queued" && run.id !== pick.id && run.id !== followup.id,
        )!;
        assert.isBelow(pick.queuePosition!, wake.queuePosition!);
        assert.isBelow(wake.queuePosition!, followup.queuePosition!);
        assert.deepEqual(followup.modelSelection, selection);
        const complete = (run: typeof sourceRun) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`${run.id}:test-completed`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "completed", completedAt: now },
                },
              ],
            });
            yield* orchestrator.resumeQueuedRuns;
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const afterSource = yield* complete(sourceRun);
        const startingPick = afterSource.runs.find((run) => run.id === pick.id)!;
        assert.equal(startingPick.status, "starting");
        assert.equal(afterSource.runs.find((run) => run.id === wake.id)?.status, "queued");
        const afterPick = yield* complete(startingPick);
        const startingWake = afterPick.runs.find((run) => run.id === wake.id);
        assert.equal(startingWake?.status, "starting");
        assert.deepEqual(startingWake?.modelSelection, modelSelection);
        assert.equal(startingWake?.providerThreadId, sourceRun.providerThreadId);
        assert.isNull(startingWake?.contextHandoffId);
        assert.deepEqual(afterPick.thread.modelSelection, selection);
        assert.equal(afterPick.runs.find((run) => run.id === followup.id)?.status, "queued");

        return;
      }
      if (queuedDuringRebuild) {
        const queued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(
          queued.runs.some(
            (run) => run.status === "queued" && run.providerContinuation !== undefined,
          ),
        );
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
      }
      const started = yield* orchestrator.getThreadProjection(threadId);
      const wakeRun = started.runs.find(
        (run) =>
          run.status === "starting" ||
          (queuedDuringRebuild &&
            run.status === "running" &&
            run.providerContinuation !== undefined),
      );
      assert.deepEqual(wakeRun?.modelSelection, modelSelection);
      assert.equal(wakeRun?.providerThreadId, sourceRun.providerThreadId);
      assert.deepEqual(started.thread.modelSelection, selected);
      if (
        scenario === "released before start" ||
        scenario === "replaced before start" ||
        scenario === "disabled before start"
      ) {
        const original = before.providerSessions.find(
          (session) => session.id === source.providerSessionId,
        )!;
        if (scenario === "disabled before start") {
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [before.thread.projectId]: {
                providerInstances: { [modelSelection.instanceId]: { enabled: false } },
              },
            },
          });
        } else {
          yield* sessions.close(original.id);
          if (scenario === "replaced before start") {
            const replacement = yield* sessions.open(opened[0]!);
            assert.deepEqual(replacement.providerSession.createdAt, original.createdAt);
          }
        }
        const openCount = opened.length;
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(opened.length, openCount);
        assert.equal(after.runs.find((run) => run.id === wakeRun?.id)?.status, "cancelled");
        assert.lengthOf(
          after.turnItems.filter(
            (item) => item.runId === wakeRun?.id && item.type === "notification",
          ),
          1,
        );
        return;
      }
      if (scenario === "instance rename before start") rebuild = yield* beginRebuild();
      if (wakeRun?.status !== "running") {
        const secondRunning = yield* watch(
          (event) =>
            isContinuationRun(event, "run.updated", "running") ||
            isContinuationRun(event, "run.updated", "cancelled"),
        );
        yield* worker.drain();
        yield* Fiber.join(secondRunning);
      }
      const secondContinuation = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      );
      assert.ok(secondContinuation !== undefined);
      const secondWaiting = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === secondContinuation.id &&
          event.payload.status === "waiting",
      );
      yield* offerAndWait(result("wake-2-result", false));
      yield* Fiber.join(secondWaiting);
      yield* worker.drain();
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        settled.runs.find((run) => run.id === secondContinuation.id)?.status,
        "completed",
      );
      assert.deepEqual(
        settled.turnItems.flatMap((item) =>
          item.runId === secondContinuation.id && item.type === "assistant_message"
            ? [item.text]
            : [],
        ),
        ["Background build finished (wake-2)."],
        "the continuation must carry only its own wake's output",
      );
      if (rebuild !== undefined) yield* finishRebuild(rebuild);
      assert.lengthOf(continuations, 2, "two wakes must offer exactly two continuations");
      assert.lengthOf(opened, openedBeforeWake, "the wake reuses its captured session");
      assert.deepEqual(settled.thread.modelSelection, selected);
      if (scenario === "changed selection") {
        assert.equal(settled.thread.activeProviderThreadId, selectedProviderThreadId);
        assert.isTrue(
          settled.providerThreads.some(
            (thread) =>
              thread.id === source.id &&
              thread.pendingBackgroundTasks?.some((task) => task.taskId === "still-running"),
          ),
        );
        const dispatched = yield* queueUserMessage("next-user-message");
        const next = dispatched.storedEvents.find(
          ({ event }) => event.type === "run.created",
        )?.event;
        assert.isTrue(
          next?.type === "run.created" &&
            next.payload.providerThreadId === selectedProviderThreadId,
        );
        assert.isFalse(
          dispatched.storedEvents.some(({ event }) => event.type === "provider-session.detached"),
        );
        assert.lengthOf(selectedTurns, 0);
        yield* worker.drain();
        assert.lengthOf(selectedTurns, 1);
        assert.deepEqual(selectedTurns[0]?.modelSelection, selection);
        assert.equal(selectedTurns[0]?.providerThread.id, selectedProviderThreadId);
        assert.equal(
          selectedTurns[0]?.providerThread.nativeThreadRef?.nativeId,
          selectedNativeThreadId,
        );
        assert.isTrue(yield* sessions.isLive(source.providerSessionId!));
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-cancelled-continuation" },
            registry,
            { runEffectWorker: false, runContinuationWorker: true, serverSettingsLayer },
          ),
          serverSettingsLayer,
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        ClaudeTestNodeServicesLayer,
        NodeCrypto.layer,
      ),
    ),
  );

it.effect.each(continuationScenarios)(
  "routes a later Claude wake after a queued continuation is cancelled (%s)",
  laterClaudeWake,
);

it.effect("admits a completed subagent child's wake during an instance rename", () =>
  laterClaudeWake("instance rename during subagent wake"),
);

it.effect("releases the wake latch when dispatch fails", () => laterClaudeWake("dispatch failure"));

it.effect("honors the selected provider host's queue hold while its adapter is absent", () =>
  laterClaudeWake("selected provider host unavailable"),
);

// A steer Claude never read runs as the next turn, between the messages sent before and after
// it, even when they share a millisecond and the later one picks another model.
it.effect.each([
  "Claude cancels it twice",
  "the Claude process exits",
  "the server restarts",
  "Claude cancels it and the user stops",
] as const)("handles an unread steer when %s", (outcome) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-unread-steer");
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const offers: SDKUserMessage[] = [];
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(sdkMessages),
            offer: (message) => Effect.sync(() => void offers.push(message)),
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Queue.shutdown(sdkMessages),
            close: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        resolveSettings: () => Promise.resolve({ effective: {}, provenance: {}, sources: [] }),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:unread-steer");
      const steerId = MessageId.make("steer");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const settled = (runId: RunId, status: "waiting") =>
        watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === status,
        );
      const pending = () =>
        watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "pending",
        );
      const answer = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            ...(result(`result-${offer.uuid}`, false) as object),
            user_message_uuid: offer.uuid,
          }),
        );
      const cancel = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            type: "command_lifecycle",
            command_uuid: offer.uuid,
            state: "cancelled",
            uuid: `cancelled-${offer.uuid}`,
            session_id: sessionId,
          }),
        );
      const offeredText = (offer: SDKUserMessage | undefined) =>
        JSON.stringify(offer?.message.content ?? null);
      const queued = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
        projection.runs
          .filter((run) => run.status === "queued")
          .toSorted(
            (left, right) =>
              (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
          ),
      );
      const queuedOrder = Effect.map(queued, (runs) =>
        runs.map((run) => [run.userMessageId, run.queueHeld === true]),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:unread-steer"),
        title: "Unread steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const send = (
        id: string,
        dispatchMode:
          | { readonly type: "start_immediately" | "queue_after_active" }
          | { readonly type: "steer_active"; readonly targetRunId: RunId },
        model?: string,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: `Message ${id}`,
          attachments: [],
          ...(model === undefined ? {} : { modelSelection: { ...modelSelection, model } }),
          dispatchMode,
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("first", { type: "start_immediately" });
      yield* worker.drain();
      yield* Fiber.join(running);
      const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* send("before", { type: "queue_after_active" });
      const unread = yield* pending();
      yield* send("steer", { type: "steer_active", targetRunId: parent.id });
      yield* worker.drain();
      yield* Fiber.join(unread);
      yield* send("after", { type: "queue_after_active" }, "claude-opus-4-1");
      assert.deepEqual(
        offers.map((offer) => offer.priority),
        [undefined, "next"],
      );

      if (outcome === "Claude cancels it twice") {
        const ended = yield* settled(parent.id, "waiting");
        const nextRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.runAttemptId !== parent.activeAttemptId,
        );
        yield* answer(offers[0]!);
        yield* cancel(offers[1]!);
        yield* Fiber.join(ended);
        yield* worker.drain();
        yield* Fiber.join(nextRunning);
        // The older message runs first; the steer waits right behind it on its own model.
        const behind = yield* queued;
        assert.deepEqual(
          behind.map((run) => run.userMessageId),
          [steerId, MessageId.make("after")],
        );
        assert.deepEqual(behind[0]?.modelSelection, modelSelection);
        assert.include(offeredText(offers[2]), "Message before");
        // Promoted into that run, Claude drops it again; it is queued again, then reaches Claude.
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("before"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: behind[0]!.id,
          targetRunId: before.id,
        });
        yield* worker.drain();
        assert.equal(offers[3]?.priority, "next");
        const beforeEnded = yield* settled(before.id, "waiting");
        yield* answer(offers[2]!);
        yield* cancel(offers[3]!);
        yield* Fiber.join(beforeEnded);
        yield* worker.drain();
        assert.deepEqual(yield* queuedOrder, [[MessageId.make("after"), false]]);
        assert.equal(offers.length, 5);
        assert.equal(offers[4]?.priority, undefined);
        assert.include(offeredText(offers[4]), "Message steer");
        return;
      }

      if (outcome === "the Claude process exits") {
        const requeued = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === steerId &&
            event.payload.status === "queued",
        );
        yield* Queue.shutdown(sdkMessages);
        yield* Fiber.join(requeued);
        yield* worker.drain();
        // The provider failure holds the queue, the follow-up included, until someone resumes it.
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          [steerId, true],
          [MessageId.make("after"), true],
        ]);
        assert.equal(offers.length, 2);
        return;
      }

      if (outcome === "Claude cancels it and the user stops") {
        yield* cancel(offers[1]!);
        const dropped = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "cancelled",
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: parent.id,
          holdQueue: true,
        });
        yield* worker.drain();
        yield* Fiber.join(dropped);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.turnItems.find((item) => item.type === "user_message" && item.messageId === steerId)
            ?.status,
          "cancelled",
        );
        assert.isTrue(
          after.turnItems.some(
            (item) => item.type === "system_notice" && item.message?.includes("Message steer"),
          ),
        );
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          [MessageId.make("after"), true],
        ]);
        return;
      }

      // Recovery cancels the run, holds the queue and leaves the unread steer pending.
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:runtime-reconcile:startup:unread-steer"),
        events: projection.runs.map((run, index) => ({
          id: EventId.make(`recovered-run-${index}`),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === parent.id
              ? { ...run, status: "cancelled" as const, completedAt: now }
              : { ...run, queueHeld: true },
        })),
      });
      yield* orchestrator.recoverDelegatedTasks;
      yield* worker.drain();
      assert.deepEqual(yield* queuedOrder, [
        [MessageId.make("before"), true],
        [steerId, true],
        [MessageId.make("after"), true],
      ]);
      assert.equal(offers.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "claude-unread-steer" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        ClaudeTestNodeServicesLayer,
        NodeCrypto.layer,
      ),
    ),
  ),
);
