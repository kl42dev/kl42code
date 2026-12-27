import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ContextRescueMethod,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { OmpAdapterV2Driver } from "@t3tools/provider-omp/server";
import { OmpSettings } from "@t3tools/provider-omp/settings";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as ContextRescueService from "../ContextRescueService.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "./OrchestratorScenario.ts";
import { layerWithRegistry } from "./ProviderReplayHarness.ts";

const decodeOmpSettings = Schema.decodeSync(OmpSettings);
const decodeRpcLine = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export const REAL_OMP_INSTANCE_ID = ProviderInstanceId.make("omp");
export const REAL_OMP_DRIVER = ProviderDriverKind.make("omp");
export const REAL_OMP_SELECTION = {
  instanceId: REAL_OMP_INSTANCE_ID,
  model: "default",
} as const;

export function ingestRealOmpTurns(input: {
  readonly name: string;
  readonly turns: ReadonlyArray<{
    readonly user: string;
    readonly assistant: string | ReadonlyArray<string>;
  }>;
  readonly threadId?: ThreadId;
  readonly projectId?: ProjectId;
  readonly createThread?: boolean;
  readonly contextRescueOrder?: ReadonlyArray<ContextRescueMethod>;
  readonly workspace?: string;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const emit = (entry: Record<string, unknown>) =>
      Queue.offer(stdout, new TextEncoder().encode(`${JSON.stringify(entry)}\n`));
    const entries: Array<Record<string, unknown>> = [];
    let leafId: string | null = null;
    let buffered = "";
    let turnNumber = 0;
    const sessionFile = `/fake/.omp/agent/sessions/rescue-${input.name}.jsonl`;
    const sessionId = `omp-native-${input.name}`;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        yield* emit({ type: "ready", protocolVersion: 1 });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.gen(function* () {
              buffered += new TextDecoder().decode(chunk);
              const lines = buffered.split("\n");
              buffered = lines.pop() ?? "";
              for (const line of lines.filter(Boolean)) {
                const rpc = decodeRpcLine(line);
                const cmd = String(rpc["type"]);
                const id = rpc["id"];
                const data =
                  cmd === "get_state"
                    ? {
                        capabilities: {},
                        sessionFile,
                        sessionId,
                        isStreaming: false,
                        isSettled: true,
                        hasPendingAsyncWork: false,
                        queuedMessageCount: 0,
                      }
                    : cmd === "get_entries"
                      ? { entries, leafId }
                      : cmd === "get_session_stats"
                        ? { sessionFile, sessionId }
                        : {};
                yield* emit({ type: "response", id, command: cmd, success: true, data });
                if (cmd === "prompt") {
                  const rawReply = input.turns[turnNumber]?.assistant ?? "ok";
                  const replies = Array.isArray(rawReply) ? rawReply : [rawReply];
                  turnNumber += 1;
                  const entryId = `omp-entry-${input.name}-${turnNumber}`;
                  entries.push({
                    id: entryId,
                    parentId: leafId,
                    type: "message",
                    message: { role: "user" },
                  });
                  leafId = entryId;
                  yield* emit({ type: "agent_start" });
                  for (const [contentIndex, reply] of replies.entries()) {
                    yield* emit({
                      type: "message_update",
                      assistantMessageEvent: {
                        type: "text_delta",
                        contentIndex,
                        delta: reply,
                      },
                    });
                    yield* emit({
                      type: "message_update",
                      assistantMessageEvent: { type: "text_end", contentIndex },
                    });
                  }
                  yield* emit({
                    type: "message_end",
                    message: {
                      role: "assistant",
                      provider: "openai",
                      model: "default",
                      content: replies.map((text) => ({ type: "text", text })),
                    },
                  });
                  yield* emit({ type: "agent_end", isTerminal: true, messages: [] });
                  yield* emit({
                    type: "prompt_result",
                    status: "completed",
                    sessionSettled: true,
                  });
                  yield* emit({ type: "session_settled" });
                }
              }
            }),
          ),
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    const layerRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
      OmpAdapterV2Driver.create({
        instanceId: REAL_OMP_INSTANCE_ID,
        displayName: undefined,
        environment: [],
        enabled: true,
        config: decodeOmpSettings({ enabled: true, binaryPath: "omp" }),
      }).pipe(Effect.map((adapter) => [adapter])),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          ProviderContinuationRequests.layer,
          TestProviderHost.layer().pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );

    const threadId = input.threadId ?? ThreadId.make(`thread-omp-${input.name}`);
    const projectId = input.projectId ?? ProjectId.make(`project-omp-${input.name}`);
    const steps: Array<OrchestratorV2ScenarioStep> = [];
    if (input.createThread !== false) {
      steps.push({
        type: "dispatch",
        command: {
          type: "thread.create",
          commandId: CommandId.make(`cmd-omp-create-${input.name}`),
          threadId,
          projectId,
          title: `OMP ${input.name}`,
          modelSelection: REAL_OMP_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        },
      });
    }
    if (input.contextRescueOrder !== undefined) {
      steps.push({
        type: "dispatch",
        command: {
          type: "thread.context-rescue-order.set",
          commandId: CommandId.make(`cmd-omp-order-${input.name}`),
          threadId,
          order: [...input.contextRescueOrder],
        },
      });
    }
    for (const [index, turn] of input.turns.entries()) {
      const ordinal = index + 1;
      steps.push(
        {
          type: "dispatch",
          command: {
            type: "message.dispatch",
            commandId: CommandId.make(`cmd-omp-turn-${input.name}-${ordinal}`),
            threadId,
            messageId: MessageId.make(`msg-omp-turn-${input.name}-${ordinal}`),
            text: turn.user,
            attachments: [],
            modelSelection: REAL_OMP_SELECTION,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          },
        },
        { type: "await_thread_idle", threadId },
      );
    }
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const workspace =
          input.workspace ??
          (yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-omp-rescue-ws-" })),
            Effect.provide(NodeServices.layer),
          ));
        return yield* runOrchestratorV2Scenario({
          name: `omp-${input.name}`,
          commands: [],
          steps,
          projectionThreadIds: [threadId],
        }).pipe(
          Effect.provide(
            layerWithRegistry(
              {
                name: `omp-${input.name}`,
                runtimePolicyOverride: { cwd: workspace },
              },
              layerRegistry,
              { databaseLayer: Layer.succeed(SqlClient.SqlClient, sql) },
            ),
            { local: true },
          ),
          Effect.provide(TestClock.layer(), { local: true }),
          Random.withSeed(0x1234_5678),
          Effect.updateContext((context: Context.Context<never>) =>
            Context.omit(ContextRescueService.ContextRescueService)(
              context as Context.Context<ContextRescueService.ContextRescueService>,
            ),
          ),
        );
      }),
    );
    const projection = result.projections.get(threadId)!;
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    )!;
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) throw new Error(`Expected OMP nativeThreadId for ${input.name}.`);
    const userItemIds = projection.turnItems
      .filter((item) => item.type === "user_message")
      .map((item) => item.id);
    const assistantItemIds = projection.turnItems
      .filter((item) => item.type === "assistant_message")
      .map((item) => item.id);
    return {
      threadId,
      thread: projection.thread,
      providerThread,
      nativeThreadId,
      instanceId: REAL_OMP_INSTANCE_ID,
      driver: REAL_OMP_DRIVER,
      selection: REAL_OMP_SELECTION,
      userItemIds,
      assistantItemIds,
      projection,
    };
  });
}

const decodeSoftInputRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sourceId: Schema.String,
      role: Schema.Literals(["user", "assistant"]),
    }),
  ),
);

export function softSourceId(prompt: string, role: "user" | "assistant"): string {
  for (const line of prompt.split("\n")) {
    const row = decodeSoftInputRecord(line);
    if (row._tag === "Some" && row.value.role === role) return row.value.sourceId;
  }
  throw new Error(`Expected a Soft input record for ${role}.`);
}
