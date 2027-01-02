import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpOrchestrationRosterResult,
} from "@t3tools/contracts";
import { McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  failureCode,
  instanceId,
  projectId,
  realOrchestratorTools,
  toolCalls,
} from "./testkit/realOrchestratorTools.ts";

const { call, launch } = toolCalls(McpServer.McpServer);

/** A thread whose agent is mid-turn, and the scope its tool calls carry. */
const agent = Effect.fnUntraced(function* (name: string, captain = false) {
  const threadId = ThreadId.make(`thread:${name}`);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title: name,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    initialMessage: { messageId: MessageId.make(`message:${name}`), text: name, attachments: [] },
    createdBy: "user",
    creationSource: "web",
    ...(captain ? { captain: true } : {}),
  });
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:box"),
    requestNamespace: `provider-session:${name}`,
    thread: {
      threadId,
      providerSessionId: `provider-session:${name}`,
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(captain ? ["orchestration", "captain"] : ["orchestration"]),
    issuedAt: 0,
  };
  return { threadId, scope };
});

const end = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`ended:${threadId}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      },
    ],
  });
});

describe("captain tools", () => {
  it.effect("a captain takes a thread over and gives it back, and nobody else can", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const captain = yield* agent("captain", true);
      const ordinary = yield* agent("ordinary");
      // A credential from when this thread was a captain must not outlive the role.
      const former = { ...ordinary.scope, capabilities: captain.scope.capabilities };
      const { threadId } = yield* agent("login");
      const lineage = Effect.map(
        orchestrator.getThreadProjection(threadId),
        ({ thread }) => thread.lineage.parentThreadId,
      );
      for (const action of ["take_over", "give_back"]) {
        const args = { threadId, action };
        assert.include(
          yield* call(ordinary.scope, "t3_captain_thread", args).pipe(
            Effect.flip,
            Effect.map(String),
          ),
          "not found",
        );
        assert.equal(
          failureCode(yield* call(former, "t3_captain_thread", args)),
          "capability_denied",
        );
      }
      assert.equal(
        failureCode(
          yield* call(captain.scope, "t3_captain_thread", { threadId, action: "give_back" }),
        ),
        "invalid_request",
      );

      yield* call(captain.scope, "t3_captain_thread", { threadId, action: "take_over" });
      assert.equal(yield* lineage, captain.threadId);
      // Its own agent did this, so the next message does not tell it again.
      const { turnItems } = yield* orchestrator.getThreadProjection(captain.threadId);
      assert.deepEqual(
        turnItems.flatMap((item) =>
          item.type === "system_notice" && item.captainThread ? [item.captainThread.told] : [],
        ),
        [true],
      );
      yield* call(captain.scope, "t3_captain_thread", { threadId, action: "give_back" });
      assert.isNull(yield* lineage);
    }).pipe(Effect.provide(realOrchestratorTools())),
  );

  it.effect("workers inherit the prompts pinned on the captain", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const captain = yield* agent("captain", true);
      yield* orchestrator.dispatch({
        type: "thread.active-prompts.set",
        commandId: CommandId.make("pin"),
        threadId: captain.threadId,
        skillNames: ["implement"],
      });
      const result = yield* call(captain.scope, "delegate_task", { task: "Fix the login crash" });
      assert.isFalse(result.isError, JSON.stringify(result.content));
      const { subagents } = yield* orchestrator.getThreadProjection(captain.threadId);
      const worker = yield* orchestrator.getThreadProjection(subagents[0]!.childThreadId!);
      assert.deepEqual(worker.thread.activePromptSkills, ["implement"]);
      assert.isNull(worker.thread.captain ?? null);
    }).pipe(Effect.provide(realOrchestratorTools())),
  );

  it.effect("does not talk past a message the user wrote meanwhile", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const captain = yield* agent("captain", true);
      const tell = call(captain.scope, "message_user", { message: "Android is on hold." });
      const { turnItems } = yield* orchestrator.getThreadProjection(captain.threadId);
      // A steer on its way to the running turn.
      const steer = {
        ...turnItems[0]!,
        id: TurnItemId.make("steer"),
        messageId: MessageId.make("message:steer"),
        text: "Ship Android first",
        status: "pending",
        completedAt: null,
      } as OrchestrationV2TurnItem;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("steered"),
            type: "turn-item.updated",
            threadId: captain.threadId,
            occurredAt: yield* DateTime.now,
            payload: steer,
          },
        ],
      });
      const refused = yield* tell;
      assert.equal(failureCode(refused), "invalid_request");
      assert.include(JSON.stringify(refused.content), "Ship Android first");
      // It was handed the message, so it is not stopped a second time.
      assert.isFalse((yield* tell).isError);
    }).pipe(Effect.provide(realOrchestratorTools())),
  );

  it.effect("the launcher and the captain both hear of the end of a launch that was moved", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const captain = yield* agent("captain", true);
      const launcher = yield* agent("launcher");
      const launched = yield* launch(launcher.scope, "Docs", {
        message: "Write the docs",
        notifyOnCompletion: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make("move"),
        threadId: launched,
        captainThreadId: captain.threadId,
      });
      yield* end(launched);
      const heard = (threadId: ThreadId, type: "message.updated" | "subagent.updated") =>
        orchestrator.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(({ event }) =>
            event.type === "subagent.updated"
              ? type === event.type && event.payload.status === "completed"
              : event.type === type && event.payload.text.includes(launched),
          ),
          Stream.runHead,
        );
      yield* heard(launcher.threadId, "message.updated");
      yield* heard(captain.threadId, "subagent.updated");
      const { subagents } = yield* orchestrator.getThreadProjection(captain.threadId);
      assert.deepEqual(
        subagents.map((task) => [task.childThreadId, task.status, task.completionDelivery?.state]),
        [[launched, "completed", "claimed"]],
      );
    }).pipe(Effect.provide(realOrchestratorTools({ launchNotices: "real" }))),
  );

  it.effect("the roster lists an idle thread a captain took over", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const captain = yield* agent("captain", true);
      const { threadId } = yield* agent("login");
      yield* end(threadId);
      yield* orchestrator.dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make("move"),
        threadId,
        captainThreadId: captain.threadId,
      });
      const { structuredContent } = yield* call(captain.scope, "t3_orchestration_roster", {});
      const roster = structuredContent as OrchestratorMcpOrchestrationRosterResult;
      assert.deepEqual(
        roster.takenOver?.items.map((row) => row.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(realOrchestratorTools())),
  );
});
