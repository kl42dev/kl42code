import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Subagent,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpOrchestrationRosterInput,
  type OrchestratorMcpOrchestrationRosterResult,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadNoteResult,
  type OrchestratorMcpThreadSendResult,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  THREAD_NOTE_MAX_LENGTH,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpServer } from "effect/ai";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as LaunchNotices from "./LaunchNotices.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  failureCode,
  instanceId,
  projectId,
  realOrchestratorTools,
  toolCalls,
} from "./testkit/realOrchestratorTools.ts";
import { readOrchestrationRoster } from "./threadRoster.ts";

const { call, launch } = toolCalls(McpServer.McpServer);

const here = EnvironmentId.make("environment:box");
const laptop = EnvironmentId.make("environment:laptop");
const driver = ProviderDriverKind.make("codex");

const callsThere: Array<{ readonly tool: string; readonly params: Record<string, unknown> }> = [];
const notices: Array<LaunchNotices.LaunchNotice> = [];
/** When the linked environment says it started a launch, by title. An older one says nothing. */
const peerTimes = new Map([
  ["Lost reply", "1969-12-31T12:00:00.000Z"],
  // Two hours ahead of a launch made here at hour 25.
  ["Own thread: reply lost, clock ahead", "1970-01-02T03:00:00.000Z"],
  ["Own thread: far ahead", "2099-01-01T00:00:00.000Z"],
]);
/** A linked environment that starts and answers whatever it is asked. */
const peers = {
  call: ((
    _scope: unknown,
    tool: { readonly name: string },
    _environmentId: unknown,
    params: Record<string, unknown>,
  ) =>
    Effect.suspend(() => {
      const known = callsThere.some((made) => made.params.title === params.title);
      callsThere.push({ tool: tool.name, params });
      if (!known && String(params.title).includes("reply lost"))
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "Out of reach." }),
        );
      if (params.message === "Refuse this")
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "Out of reach." }),
        );
      return Effect.succeed(
        tool.name === "t3_thread_launch"
          ? {
              threadId: String(params.title).startsWith("Own thread: ")
                ? `thread:${params.title}`
                : "thread:laptop-launched",
              link: "[Laptop work](t3-thread://v2/environment:laptop/thread:laptop-launched)",
              projectId: "project:laptop",
              modelSelection: { instanceId, model: "gpt-5" },
              runId: "run:laptop-launched",
              status: "running",
              ...(typeof params.title === "string" && peerTimes.has(params.title)
                ? { launchedAt: peerTimes.get(params.title) }
                : {}),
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
    })) as never,
  readThread: (() => Effect.succeed({ thread: { title: "Laptop peer" } })) as never,
  waitForThread: () => Effect.never,
};
const layer = realOrchestratorTools({
  peers,
  remoteDelegation: { followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent) },
  launchNotices: {
    watch: (notice) => Effect.sync(() => void notices.push(notice)),
    recordAttempt: () => Effect.asSome(DateTime.now),
  },
});

/** A thread here whose agent is mid-turn, and the scope its tool calls carry. */
const caller = Effect.fnUntraced(function* (name: string, started = true) {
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
    ...(started
      ? {
          initialMessage: {
            messageId: MessageId.make(`message:${name}`),
            text: "Coordinate the release",
            attachments: [],
          },
        }
      : {}),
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
const roster = (
  scope: McpInvocationContext.McpInvocationScope,
  args: OrchestratorMcpOrchestrationRosterInput = {},
) =>
  answer<OrchestratorMcpOrchestrationRosterResult>(scope, "t3_orchestration_roster", { ...args });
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
      // Only a linked environment has a use for the time its peer reports.
      for (const from of [
        scope,
        {
          ...scope,
          thread: undefined,
          client: { sessionId: "cli", label: "CLI", access: "full-access" as const },
        },
      ])
        assert.notProperty(
          yield* answer(from, "t3_thread_launch", {
            projectId,
            title: "Lost reply",
            environmentId: laptop,
            modelSelection: { instanceId, model: "gpt-5" },
          }),
          "launchedAt",
        );
      const { launched, coordinated, counts } = yield* roster(scope);
      assert.sameMembers(ids(launched), [
        local,
        batched!.threadId,
        ThreadId.make("thread:laptop-launched"),
      ]);
      assert.deepEqual(ids(coordinated), []);
      assert.equal(counts.activeLaunched, 0);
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

  it.effect("a replayed launch keeps the time its notice counts from", () =>
    Effect.gen(function* () {
      const { scope } = yield* caller("replayer");
      const start = Effect.fnUntraced(function* (title: string, args: Record<string, unknown>) {
        const watched = notices.length;
        yield* launch(scope, title, { ...args, notifyOnCompletion: true });
        assert.equal(notices.length, watched + 1);
        return DateTime.toEpochMillis(notices.at(-1)!.launchedAt);
      });
      const local = { message: "Go", clientRequestId: "replayed" };
      const elsewhere = { environmentId: laptop, clientRequestId: "replayed-there" };
      const first = [yield* start("Here", local), yield* start("There", elsewhere)];
      yield* TestClock.adjust("25 hours");
      assert.deepEqual([yield* start("Here", local), yield* start("There", elsewhere)], first);
      // Its first reply never came, so only the other machine knows when it started.
      assert.equal(
        yield* start("Lost reply", { environmentId: laptop }),
        Date.UTC(1969, 11, 31, 12),
      );

      // The answering side tells a linked environment, and only that one.
      const linked = {
        ...scope,
        thread: undefined,
        client: {
          sessionId: "laptop",
          label: "Laptop",
          access: "full-access" as const,
          linked: true,
        },
      };
      const started = yield* answer<{ readonly launchedAt?: string }>(linked, "t3_thread_launch", {
        projectId,
        title: "For the laptop",
        message: "Go",
        modelSelection: { instanceId, model: "gpt-5" },
      });
      assert.equal(started.launchedAt, DateTime.formatIso(yield* DateTime.now));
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
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const delivered = Effect.map(
        store.getThreadProjection(peer),
        ({ messages }) => messages.length,
      );
      const before = [callsThere.length, yield* delivered];
      for (const target of [{}, { environmentId: laptop }]) {
        for (const from of [scope, outside])
          assert.equal(
            failureCode(
              yield* call(from, "t3_thread_send", {
                threadId: peer,
                message: "Hi",
                ...target,
                link: false,
                linkNote: "why",
              }),
            ),
            "invalid_request",
          );
        for (const wish of [{ link: true }, { linkNote: "Owns the API" }])
          assert.equal(
            failureCode(
              yield* call(outside, "t3_thread_send", {
                threadId: peer,
                message: "Hi",
                ...target,
                ...wish,
              }),
            ),
            "target_required",
          );
      }
      assert.deepEqual([callsThere.length, yield* delivered], before);
    }),
  );

  it.effect("records nothing about a call the linked environment refused", () =>
    Effect.gen(function* () {
      const { scope } = yield* caller("refused");
      const watched = notices.length;
      const refused = { environmentId: laptop, message: "Refuse this" };
      const send = { ...refused, threadId: "thread:laptop-peer", link: true };
      assert.isTrue((yield* call(scope, "t3_thread_send", send)).isError);
      const start = {
        ...refused,
        projectId,
        title: "Refused work",
        modelSelection: { instanceId, model: "gpt-5" },
        notifyOnCompletion: true,
      };
      assert.isTrue((yield* call(scope, "t3_thread_launch", start)).isError);
      const { launched, coordinated } = yield* roster(scope);
      assert.deepEqual([...launched.items, ...coordinated.items], []);
      assert.equal(notices.length, watched);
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
      for (const text of [undefined, "x".repeat(THREAD_NOTE_MAX_LENGTH + 1)]) {
        const refused = yield* call(scope, "t3_thread_note", { action: "set", text }).pipe(
          Effect.map((result) => result.isError === true),
          Effect.orElseSucceed(() => true),
        );
        assert.isTrue(refused);
      }
      assert.isNull((yield* note({ action: "set", text: " \n" })).note);
      yield* note({ action: "set", text: "Ship after QA." });
      assert.isNull((yield* note({ action: "clear" })).note);
    }),
  );

  const taskOf = (threadId: ThreadId) =>
    Effect.fnUntraced(function* (
      name: string,
      minute: number,
      fields: Partial<OrchestrationV2Subagent>,
    ) {
      const store = yield* ProjectionStore.ProjectionStoreV2;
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
  const awaitsAnswer = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
      id: EventId.make(`event:roster:request:${threadId}`),
      type: "runtime-request.updated",
      threadId,
      nodeId: NodeId.make("node:roster:request"),
      occurredAt: DateTime.makeUnsafe(0),
      payload: {
        id: RuntimeRequestId.make(`request:roster:${threadId}`),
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
  });

  it.effect("lists open delegates, counts their requests, and bounds finished ones", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("delegator");
      const { threadId: child } = yield* caller("delegate-child");
      const task = taskOf(threadId);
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
      yield* awaitsAnswer(child);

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
      assert.deepInclude(counts, { activeDelegates: 2, finishedDelegates: 12 });
      assert.equal(counts.pendingRequests, 1);
      assert.notInclude(JSON.stringify(delegates), "leaves out");

      const open = yield* roster(scope, { includeFinished: false });
      assert.deepEqual(
        open.delegates.items.map((item) => item.taskId),
        [remote, local],
      );
      assert.equal(open.delegates.omittedCount, 0);
      assert.equal(open.counts.finishedDelegates, 12);
    }),
  );

  it.effect("reads a link removed meanwhile as there or gone, never in between", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("interleaved");
      const { threadId: peer } = yield* caller("interleaved-peer");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const change = (type: "record" | "remove", at: number) =>
        threads.dispatch({
          commandId: CommandId.make(`interleaved:${type}:${at}`),
          threadId,
          ...(type === "record"
            ? { type: "thread.link.record", targetThreadId: peer, kind: "coordinated" }
            : { type: "thread.link.remove", linkId: `local:${peer}` }),
        });
      let calls = Infinity;
      for (let at = 0; at < calls; at += 1) {
        yield* change("record", at);
        calls = 0;
        // Removes the link just before call number `at` that the roster makes.
        const interleaving = new Proxy(threads, {
          get: (target, name) => {
            const method = Reflect.get(target, name);
            if (typeof method !== "function") return method;
            return (...args: ReadonlyArray<unknown>): Effect.Effect<unknown> =>
              Effect.suspend(() => {
                const read = Reflect.apply(method, target, args) as Effect.Effect<unknown>;
                calls += 1;
                return calls - 1 === at
                  ? Effect.andThen(Effect.orDie(change("remove", at)), read)
                  : read;
              });
          },
        });
        const { counts, coordinated } = yield* readOrchestrationRoster(
          interleaving,
          { ...scope, thread: scope.thread! },
          {},
        );
        const seen = [
          counts.activeCoordinated,
          coordinated.items.length,
          coordinated.omittedCount,
          ...coordinated.items.map(({ status }) => status),
        ];
        assert.isTrue(
          [0, 1].includes(seen[0] as number) && seen[0] === seen[1] && seen[2] === 0,
          `call ${at}: ${seen.join()}`,
        );
      }
    }),
  );

  it.effect("counts work beyond what it lists, and a shared thread's requests once", () =>
    Effect.gen(function* () {
      const { threadId, scope } = yield* caller("overloaded");
      const { threadId: child } = yield* caller("overloaded-child");
      const { threadId: buried } = yield* caller("overloaded-peer");
      yield* awaitsAnswer(child);
      const task = taskOf(threadId);
      yield* task("oldest-open", 0, { status: "running", childThreadId: child });
      for (let index = 1; index <= 30; index += 1)
        yield* task(`open-${index}`, index, { status: "running" });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const link = Effect.fnUntraced(function* (target: ThreadId, second: number) {
        const at = DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
        const id = `local:${target}`;
        yield* store.apply({
          id: EventId.make(`event:${threadId}:${id}`),
          type: "thread-link.updated",
          threadId,
          occurredAt: at,
          payload: {
            id,
            sourceThreadId: threadId,
            kind: "coordinated",
            targetEnvironmentId: null,
            targetThreadId: target,
            targetTitle: null,
            createdBy: "agent",
            createdAt: at,
            updatedAt: at,
            hiddenAt: null,
          },
        });
      });
      yield* link(buried, 0);
      yield* link(child, 1);
      for (let index = 2; index <= 200; index += 1)
        yield* link(ThreadId.make(`thread:gone-${index}`), index);
      // Reading either of these would fail the roster: it reads only what it lists or counts.
      const { threadId: idle } = yield* caller("overloaded-idle", false);
      yield* link(idle, 2);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${idle}`;
      yield* sql`UPDATE orchestration_v2_projection_thread_links SET payload_json = '{}'
        WHERE source_thread_id = ${threadId} AND target_thread_id = 'thread:gone-3'`;

      const { delegates, coordinated, counts } = yield* roster(scope);
      assert.deepEqual(counts, {
        activeDelegates: 31,
        finishedDelegates: 0,
        activeLaunched: 0,
        activeCoordinated: 2,
        pendingRequests: 1,
      });
      assert.deepEqual([delegates.items.length, delegates.omittedCount], [30, 1]);
      assert.deepEqual(ids(coordinated).slice(0, 2), [child, buried]);
      assert.deepEqual([coordinated.items.length, coordinated.omittedCount], [12, 190]);

      const open = yield* roster(scope, { includeFinished: false });
      assert.deepEqual(open.coordinated, {
        items: coordinated.items.slice(0, 2),
        omittedCount: 0,
      });

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.link.hide",
        commandId: CommandId.make("hide:overloaded-peer"),
        threadId,
        linkId: `local:${buried}`,
      });
      assert.equal((yield* roster(scope)).counts.activeCoordinated, 1);
      const all = yield* roster(scope, { includeHidden: true });
      assert.equal(all.counts.activeCoordinated, 2);
      assert.deepEqual(
        all.coordinated.items.filter((item) => item.hidden).map((item) => item.threadId),
        [buried],
      );
    }),
  );
});

it.layer(realOrchestratorTools({ peers, launchNotices: "real" }))(
  "a remote launch's notice",
  (it) => {
    it.effect("ends a day after the launch was first asked for, whatever the replies say", () =>
      Effect.gen(function* () {
        const { threadId, scope } = yield* caller("remote-launcher");
        const sql = yield* SqlClient.SqlClient;
        const start = (title: string, clientRequestId?: string, notifyOnCompletion = true) =>
          call(scope, "t3_thread_launch", {
            projectId,
            title,
            message: "Go",
            environmentId: laptop,
            modelSelection: { instanceId, model: "gpt-5" },
            notifyOnCompletion,
            ...(clientRequestId === undefined ? {} : { clientRequestId }),
          });
        const deadlines = Effect.map(
          sql<{ readonly expires_at: string }>`
          SELECT expires_at FROM orchestration_v2_launch_notices WHERE caller_thread_id = ${threadId}
        `,
          (rows) => rows.map(({ expires_at }) => expires_at),
        );
        // Variant 1: attempt insert failure refuses BEFORE calling peer.
        yield* sql.unsafe(`CREATE TRIGGER refuse_attempts
        BEFORE INSERT ON orchestration_v2_launch_attempts
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);
        assert.isTrue(
          (yield* start("Own thread: reply lost, store failed", "store-failed-key", true)).isError,
        );
        assert.deepEqual(
          callsThere.filter((made) => made.params.title === "Own thread: reply lost, store failed"),
          [],
        );
        yield* sql.unsafe("DROP TRIGGER refuse_attempts");

        // Variant 2: toggling notifyOnCompletion false -> true on retry at hour 25 stores no notice.
        assert.isTrue(
          (yield* start("Own thread: reply lost, toggled", "toggled-key", false)).isError,
        );
        yield* TestClock.adjust("25 hours");
        assert.isFalse(
          (yield* start("Own thread: reply lost, toggled", "toggled-key", true)).isError,
        );
        assert.deepEqual(yield* deadlines, [], "toggled launch expired at hour 24");

        for (const title of [
          "Own thread: reply lost by an older machine",
          "Own thread: reply lost, clock ahead",
        ]) {
          assert.isTrue((yield* start(title, title)).isError);
          yield* TestClock.adjust("25 hours");
          assert.isFalse((yield* start(title, title)).isError);
          assert.deepEqual(yield* deadlines, [], title);
        }

        yield* sql.unsafe(`CREATE TRIGGER refuse_links
        BEFORE INSERT ON orchestration_v2_projection_thread_links
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);
        assert.isFalse((yield* start("Own thread: older machine")).isError);
        assert.deepEqual(yield* deadlines, [], "nothing says when it started");
        assert.isFalse((yield* start("Own thread: far ahead")).isError);
        assert.deepEqual(yield* deadlines, [
          DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 })),
        ]);
      }),
    );
  },
);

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
