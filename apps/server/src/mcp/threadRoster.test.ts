import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpOrchestrationRosterResult,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadNoteResult,
  type OrchestratorMcpThreadSendResult,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  THREAD_NOTE_MAX_LENGTH,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { McpServer } from "effect/ai";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as LaunchNotices from "./LaunchNotices.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  failureCode,
  instanceId,
  projectId,
  realOrchestratorTools,
  toolCalls,
} from "./testkit/realOrchestratorTools.ts";

const { call, launch } = toolCalls(McpServer.McpServer);

const here = EnvironmentId.make("environment:box");
const laptop = EnvironmentId.make("environment:laptop");
const driver = ProviderDriverKind.make("codex");

const callsThere: Array<{ readonly tool: string; readonly params: Record<string, unknown> }> = [];
const notices: Array<LaunchNotices.LaunchNotice> = [];
/** A linked environment that starts and answers whatever it is asked. */
const layer = realOrchestratorTools({
  peers: {
    call: ((
      _scope: unknown,
      tool: { readonly name: string },
      _environmentId: unknown,
      params: Record<string, unknown>,
    ) => {
      callsThere.push({ tool: tool.name, params });
      return Effect.succeed(
        tool.name === "t3_thread_launch"
          ? {
              threadId: "thread:laptop-launched",
              link: "[Laptop work](t3-thread://v2/environment:laptop/thread:laptop-launched)",
              projectId: "project:laptop",
              modelSelection: { instanceId, model: "gpt-5" },
              runId: "run:laptop-launched",
              status: "running",
            }
          : {
              threadId: "thread:laptop-peer",
              link: "[Laptop peer](t3-thread://v2/environment:laptop/thread:laptop-peer)",
              messageId: "message:laptop",
              runId: "run:laptop",
              status: "running",
              delivery: "started",
            },
      );
    }) as never,
    readThread: (() => Effect.succeed({ thread: { title: "Laptop peer" } })) as never,
  },
  remoteDelegation: { followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent) },
  launchNotices: { watch: (notice) => Effect.sync(() => void notices.push(notice)) },
});

/** A thread here whose agent is mid-turn, and the scope its tool calls carry. */
const caller = Effect.fnUntraced(function* (name: string) {
  const threadId = ThreadId.make(`thread:${name}`);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title: `Title of ${name}`,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    initialMessage: {
      messageId: MessageId.make(`message:${name}`),
      text: "Coordinate the release",
      attachments: [],
    },
    createdBy: "user",
    creationSource: "web",
  });
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: here,
    requestNamespace: `provider-session:${name}`,
    thread: {
      threadId,
      providerSessionId: `provider-session:${name}`,
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
  return { threadId, scope };
});

const answer = Effect.fnUntraced(function* <A>(
  scope: McpInvocationContext.McpInvocationScope,
  tool: string,
  args: Record<string, unknown> = {},
) {
  const result = yield* call(scope, tool, args);
  assert.isFalse(result.isError, JSON.stringify(result.content));
  return result.structuredContent as A;
});
const roster = (scope: McpInvocationContext.McpInvocationScope) =>
  answer<OrchestratorMcpOrchestrationRosterResult>(scope, "t3_orchestration_roster");
const ids = (section: { readonly items: ReadonlyArray<{ readonly threadId: ThreadId }> }) =>
  section.items.map(({ threadId }) => threadId);

it.layer(layer)("a thread's roster", (it) => {
  it.effect("keeps what it launched, here and in a linked environment", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("launcher");
      const local = yield* launch(scope, "Local work", { clientRequestId: "once" });
      const [batched] = (yield* answer<OrchestratorMcpCreateThreadsResult>(
        scope,
        "create_threads",
        { threads: [{ title: "Batched work" }] },
      )).threads;
      yield* launch(scope, "Laptop work", { environmentId: laptop, notifyOnCompletion: true });

      const store = yield* ProjectionStore.ProjectionStoreV2;
      for (const id of [local, batched!.threadId])
        assert.deepEqual((yield* store.getThreadProjection(id)).thread.launchedFrom, { threadId });
      const { launched, coordinated, counts } = yield* roster(scope);
      assert.sameMembers(ids(launched), [
        local,
        batched!.threadId,
        ThreadId.make("thread:laptop-launched"),
      ]);
      assert.deepEqual(ids(coordinated), []);
      assert.equal(counts.launched.total, 3);
      const remote = launched.items.find((item) => item.environmentId === laptop);
      assert.deepInclude(remote, { title: "Laptop work", status: null, pendingRequestCount: null });

      // An older machine refuses a field it does not know, so it never sees the one kept here.
      assert.notProperty(callsThere.at(-1)?.params, "notifyOnCompletion");
      assert.deepInclude(notices.at(-1), {
        callerId: threadId,
        environmentId: laptop,
        runId: RunId.make("run:laptop-launched"),
      });

      // The launched thread's own roster says where it came from.
      const child = { ...scope, thread: { ...scope.thread!, threadId: local } };
      assert.deepEqual((yield* roster(child)).origin, {
        launchedFrom: { threadId, title: "Title of launcher" },
      });

      // Replaying a launch does not bring back a link the user hid since.
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.link.hide",
        commandId: CommandId.make("hide:local"),
        threadId,
        linkId: `local:${local}`,
      });
      assert.equal(yield* launch(scope, "Local work", { clientRequestId: "once" }), local);
      assert.notInclude(ids((yield* roster(scope)).launched), local);
    }),
  );

  it.effect("links a peer only when asked", () =>
    Effect.gen(function* () {
      const { scope } = yield* caller("coordinator");
      const { threadId: peer } = yield* caller("peer");
      const linked = () => Effect.map(roster(scope), ({ coordinated }) => coordinated.items);
      const send = (args: Record<string, unknown>) =>
        answer<OrchestratorMcpThreadSendResult>(scope, "t3_thread_send", {
          threadId: peer,
          message: "The API is frozen.",
          ...args,
        });

      assert.notProperty(yield* send({}), "linked");
      assert.deepEqual(yield* linked(), []);
      assert.isTrue((yield* send({ linkNote: "Owns the API" })).linked);
      const [item] = yield* linked();
      assert.deepInclude(item, {
        threadId: peer,
        title: "Title of peer",
        note: "Owns the API",
        link: `[Title of peer](t3-thread://v2/${here}/${peer})`,
      });

      yield* send({ environmentId: laptop, link: true, threadId: "thread:laptop-peer" });
      assert.notProperty(callsThere.at(-1)?.params, "link");
      const remote = (yield* linked()).find((entry) => entry.environmentId === laptop);
      assert.deepInclude(remote, {
        threadId: ThreadId.make("thread:laptop-peer"),
        title: "Laptop peer",
      });

      const link = (args: Record<string, unknown>) => call(scope, "t3_thread_link", args);
      for (const target of [
        { targetThreadId: peer },
        { targetThreadId: "thread:laptop-peer", targetEnvironmentId: laptop },
      ])
        assert.isFalse((yield* link({ action: "unlink", ...target })).isError);
      assert.deepEqual(yield* linked(), []);
      assert.isFalse(
        (yield* link({ action: "link", targetThreadId: peer, targetEnvironmentId: here })).isError,
      );
      assert.deepEqual(
        (yield* linked()).map((entry) => [entry.threadId, entry.environmentId]),
        [[peer, undefined]],
      );
      assert.isTrue((yield* link({ action: "link", targetThreadId: "thread:nowhere" })).isError);

      // Outside a thread there is no roster to keep a link on.
      const outside = {
        ...scope,
        thread: undefined,
        client: { sessionId: "cli", label: "CLI", access: "full-access" as const },
      };
      assert.equal(
        failureCode(
          yield* call(outside, "t3_thread_send", { threadId: peer, message: "Hi", link: true }),
        ),
        "target_required",
      );
    }),
  );

  it.effect("holds the thread's note", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("note");
      const note = (args: Record<string, unknown>) =>
        answer<OrchestratorMcpThreadNoteResult>(scope, "t3_thread_note", args);
      assert.deepEqual(yield* note({ action: "read" }), { threadId, note: null });
      yield* note({ action: "set", text: "Ship after QA." });
      assert.deepInclude((yield* note({ action: "read" })).note, {
        text: "Ship after QA.",
        updatedBy: "agent",
      });
      assert.equal((yield* roster(scope)).note?.text, "Ship after QA.");
      for (const text of [undefined, " ", "x".repeat(THREAD_NOTE_MAX_LENGTH + 1)]) {
        const refused = yield* call(scope, "t3_thread_note", { action: "set", text }).pipe(
          Effect.map((result) => result.isError === true),
          Effect.orElseSucceed(() => true),
        );
        assert.isTrue(refused);
      }
      assert.isNull((yield* note({ action: "clear" })).note);
    }),
  );

  it.effect("lists open delegates, counts their requests, and bounds finished ones", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("delegator");
      const { threadId: child } = yield* caller("delegate-child");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const task = Effect.fnUntraced(function* (
        name: string,
        minute: number,
        fields: Partial<OrchestrationV2Subagent>,
      ) {
        const id = NodeId.make(`node:roster:${name}`);
        const updatedAt = DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, minute));
        yield* store.apply({
          id: EventId.make(`event:roster:${name}`),
          type: "subagent.updated",
          threadId,
          nodeId: id,
          driver,
          providerInstanceId: instanceId,
          occurredAt: updatedAt,
          payload: {
            id,
            threadId,
            runId: null,
            parentNodeId: NodeId.make("node:roster:parent"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "A prompt the roster leaves out",
            title: name,
            model: "gpt-5",
            status: "completed",
            result: "A result the roster leaves out",
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
            ...fields,
          },
        });
        return id;
      });
      for (let index = 0; index < 12; index += 1) yield* task(`finished-${index}`, 10 + index, {});
      yield* task("native", 40, { origin: "provider_native", status: "running" });
      const local = yield* task("local", 1, { status: "waiting", childThreadId: child });
      const remote = yield* task("remote", 2, {
        status: "running",
        remoteChild: {
          environmentId: laptop,
          threadId: ThreadId.make("thread:t"),
          label: "Laptop",
        },
      });
      yield* store.apply({
        id: EventId.make("event:roster:request"),
        type: "runtime-request.updated",
        threadId: child,
        nodeId: NodeId.make("node:roster:request"),
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: RuntimeRequestId.make("request:roster"),
          nodeId: NodeId.make("node:roster:request"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.makeUnsafe(0),
          resolvedAt: null,
        },
      });

      const { delegates, counts } = yield* roster(scope);
      assert.deepEqual(
        delegates.items
          .slice(0, 3)
          .map((item) => [
            item.taskId,
            item.childThreadId,
            item.environmentId,
            item.status,
            item.pendingRequestCount,
          ]),
        [
          [remote, ThreadId.make("thread:t"), laptop, "running", null],
          [local, child, undefined, "waiting", 1],
          [NodeId.make("node:roster:finished-11"), null, undefined, "completed", 0],
        ],
      );
      assert.equal(delegates.items.length, 12);
      assert.equal(delegates.omittedCount, 2);
      assert.deepEqual(counts.delegates, { total: 14, active: 2 });
      assert.equal(counts.pendingRequests, 1);
      assert.notInclude(JSON.stringify(delegates), "leaves out");
    }),
  );
});

it.layer(layer)("t3_thread_list by origin", (it) => {
  it.effect("finds a thread's launches and children, one launch, and archived threads", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("lister");
      const list = (args: Record<string, unknown>, from = scope) =>
        answer<OrchestratorMcpThreadListResult>(from, "t3_thread_list", args).pipe(
          Effect.map(({ threads }) => threads.map((thread) => thread.threadId)),
        );
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      assert.deepEqual(yield* list({ clientRequestId: "lost-reply" }), []);
      const first = yield* launch(scope, "First", { clientRequestId: "lost-reply" });
      const second = yield* launch(scope, "Second");

      assert.sameMembers(yield* list({ launchedByThreadId: threadId }), [first, second]);
      assert.deepEqual(yield* list({ clientRequestId: "lost-reply" }), [first]);
      // The key is the caller's own.
      const other = { ...scope, requestNamespace: "provider-session:other" };
      assert.deepEqual(yield* list({ clientRequestId: "lost-reply" }, other), []);

      const fork = ThreadId.make("thread:lister-fork");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { thread } = yield* store.getThreadProjection(second);
      yield* store.apply({
        id: EventId.make("event:lister-fork"),
        type: "thread.created",
        threadId: fork,
        occurredAt: thread.createdAt,
        payload: {
          ...thread,
          id: fork,
          lineage: {
            rootThreadId: threadId,
            parentThreadId: threadId,
            relationshipToParent: "subagent",
          },
        },
      });
      // Naming a parent asks for its subagents, whatever `includeSubagents` says.
      assert.deepEqual(yield* list({ parentThreadId: threadId, includeSubagents: false }), [fork]);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:first"),
        threadId: first,
      });
      assert.notInclude(yield* list({ launchedByThreadId: threadId }), first);
      const archived = yield* answer<OrchestratorMcpThreadListResult>(scope, "t3_thread_list", {
        launchedByThreadId: threadId,
        archived: true,
      });
      assert.deepEqual(
        archived.threads.map((entry) => [entry.threadId, entry.archivedAt !== undefined]),
        [[first, true]],
      );
    }),
  );
});
