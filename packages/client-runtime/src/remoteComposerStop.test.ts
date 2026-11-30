import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as composerStop from "./remoteComposerStop.ts";
import { v2Now, v2Projection, v2ThreadId } from "./state/orchestrationV2TestFixtures.ts";
import { composerStopWorkAtom } from "./state/remoteComposerStop.ts";
import { createEnvironmentThreadDetailAtoms } from "./state/threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./state/threadState.ts";

const peer = {
  environmentId: EnvironmentId.make("peer"),
  threadId: ThreadId.make("child"),
  label: "Peer",
};
const run: OrchestrationV2Run = {
  id: RunId.make("parent-run"),
  threadId: v2ThreadId,
  ordinal: 1,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("parent-message"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: v2Now,
  startedAt: v2Now,
  completedAt: v2Now,
  checkpointId: null,
  contextHandoffId: null,
};
const task: OrchestrationV2Subagent = {
  id: NodeId.make("remote-task"),
  threadId: v2ThreadId,
  runId: run.id,
  parentNodeId: NodeId.make("parent-node"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: run.providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  remoteChild: peer,
  nativeTaskRef: null,
  prompt: "Delegate",
  title: null,
  model: null,
  status: "running",
  result: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
};
const item = {
  id: TurnItemId.make("work-item"),
  threadId: v2ThreadId,
  runId: run.id,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
} as const;
const remoteItem = {
  ...item,
  type: "subagent",
  subagentId: task.id,
  origin: "app_owned",
  driver: task.driver,
  providerInstanceId: task.providerInstanceId,
  childThreadId: null,
  prompt: task.prompt,
  result: null,
} satisfies OrchestrationV2TurnItem;
const remote: OrchestrationV2ThreadProjection = { ...v2Projection, runs: [run], subagents: [task] };
const local = {
  ...task,
  id: NodeId.make("local-task"),
  remoteChild: undefined,
  childThreadId: ThreadId.make("local-child"),
};
const start = "2026-06-20T00:00:00.000Z";

it.each([
  ["a direct remote child", remote, true],
  ["an app-owned delegation item by ID", { ...remote, turnItems: [remoteItem] }, true],
  [
    "a remote turn item missing its task row",
    {
      ...remote,
      turnItems: [{ ...remoteItem, subagentId: NodeId.make("older-task"), remoteChild: peer }],
    },
    true,
  ],
  [
    "a finished local child",
    { ...remote, subagents: [task, { ...local, result: "Done", status: "completed" }] },
    true,
  ],
  ["an unfinished local child", { ...remote, subagents: [task, local] }, false],
  ["a local hop to a remote child", { ...remote, subagents: [local] }, false],
  ["a finished remote child", { ...remote, subagents: [{ ...task, result: "Done" }] }, false],
  ...(["preparing", "starting", "running", "queued"] as const).map(
    (status) => [status, { ...remote, runs: [{ ...run, status }] }, false] as const,
  ),
  [
    "an active provider-native subagent",
    {
      ...remote,
      subagents: [task, { ...local, origin: "provider_native" }],
    },
    false,
  ],
  [
    "provider-owned background work",
    {
      ...remote,
      providerThreads: [
        {
          id: ProviderThreadId.make("background-provider"),
          driver: task.driver,
          providerInstanceId: run.providerInstanceId,
          providerSessionId: null,
          appThreadId: v2ThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: v2Now,
          updatedAt: v2Now,
        },
      ],
    },
    false,
  ],
  [
    "a local background tool",
    {
      ...remote,
      turnItems: [{ ...item, type: "dynamic_tool", toolName: "tool", input: "" }],
    },
    false,
  ],
  [
    "automatic limit recovery",
    {
      ...remote,
      thread: {
        ...remote.thread,
        limitRecovery: { runId: run.id, resetAt: start, autoResume: true },
      },
    },
    false,
  ],
  [
    "a pending link request",
    {
      ...remote,
      turnItems: [{ ...item, type: "link_request", linkStatus: "pending", reason: "Link" }],
    },
    false,
  ],
  [
    "a pending link whose turn item already completed",
    {
      ...remote,
      turnItems: [
        {
          ...item,
          type: "link_request",
          status: "completed",
          linkStatus: "pending",
          reason: "Link",
        },
      ],
    },
    false,
  ],
  [
    "a watched pull request",
    {
      ...remote,
      thread: {
        ...remote.thread,
        pullRequests: [
          {
            host: "github.com",
            repository: "fixture/project",
            number: 1,
            source: "agent",
            url: "https://github.com/fixture/project/pull/1",
            linkedAt: start,
            snapshot: null,
            stack: null,
            watch: {
              startedAt: start,
              remarksThrough: start,
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ],
      },
    },
    false,
  ],
] as const)("classifies visible work with %s", (_name, projection, eligible) => {
  expect(composerStop.deriveComposerStopWork(projection).remoteOnly).toBe(eligible);
});

it("offers no Stop once the queue is held, and keeps held mixed work out of guarded Stop", () => {
  const queued = { ...run, id: RunId.make("queued"), ordinal: 2, status: "queued" } as const;
  const localQueue = { ...v2Projection, runs: [run, queued] };
  const heldRuns = [run, { ...queued, queueHeld: true }];
  const action = (projection: OrchestrationV2ThreadProjection) =>
    composerStop.presentComposerStopAction(
      {
        work: composerStop.deriveComposerStopWork(projection),
        connection: {},
        canOperate: true,
        guarded: true,
        threadStop: true,
      },
      { client: "mobile", access: "direct" },
      null,
      false,
    );
  expect(action(localQueue).kind).toBe("ordinary");
  expect(action({ ...localQueue, runs: heldRuns })).toEqual({
    kind: "none",
    enabled: false,
    reason: "no_work",
  });
  expect(action({ ...remote, runs: heldRuns }).kind).toBe("ordinary");
});

it("classifies once across 100 streamed text chunks and again on a work change", () => {
  const assistant = {
    ...item,
    type: "assistant_message",
    messageId: MessageId.make("reply"),
    text: "",
    streaming: true,
  } as const;
  const stateAtom = Atom.make(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some<OrchestrationV2ThreadProjection>({ ...remote, turnItems: [assistant] }),
    }),
  );
  const detail = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();
  using classify = vi.spyOn(composerStop, "deriveComposerStopWork");
  const work = composerStopWorkAtom(
    detail.quietThreadAtom({ environmentId: peer.environmentId, threadId: v2ThreadId }),
  );
  const unmount = registry.mount(work);
  try {
    const first = registry.get(work);
    for (let index = 0; index < 100; index += 1) {
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some({ ...remote, turnItems: [{ ...assistant, text: String(index) }] }),
        }),
      );
      expect(registry.get(work)).toBe(first);
    }
    expect(classify).toHaveBeenCalledTimes(1);
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some({
          ...remote,
          subagents: [...remote.subagents, local],
          turnItems: [assistant],
        }),
      }),
    );
    expect(registry.get(work)?.remoteOnly).toBe(false);
    expect(classify).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    registry.dispose();
  }
});
