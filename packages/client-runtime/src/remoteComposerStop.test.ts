import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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
const providerThread: OrchestrationV2ProviderThread = {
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
};
const pullRequest = {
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
} satisfies ThreadPullRequestLink;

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
  ["provider-owned background work", { ...remote, providerThreads: [providerThread] }, false],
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
        pullRequests: [pullRequest],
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

const command = { ...item, type: "command_execution", input: "echo test", output: "" } as const;
const assistant = {
  ...item,
  type: "assistant_message",
  messageId: MessageId.make("reply"),
  text: "",
  streaming: true,
} as const;

it.each([
  ["assistant text", assistant, (chunk: string) => ({ ...assistant, text: chunk })],
  ["command output", command, (chunk: string) => ({ ...command, output: chunk })],
] as const)(
  "classifies once across 100 %s chunks and again on a work change",
  (_kind, initial, stream) => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>({ ...remote, turnItems: [initial] }),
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
            data: Option.some({ ...remote, turnItems: [stream(String(index))] }),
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
  },
);

const limitRecovery = { runId: run.id, resetAt: start, autoResume: true };
const recoveryRun = {
  ...run,
  rootNodeId: task.parentNodeId,
  managedHostRecovery: { state: "draining" as const },
};
const linkedTask = { ...remoteItem, remoteChild: peer };
const tool = {
  ...item,
  type: "dynamic_tool",
  id: TurnItemId.make("tool"),
  toolName: "tool",
  input: {},
} as const;
const link = {
  ...item,
  type: "link_request",
  id: TurnItemId.make("link"),
  linkStatus: "pending",
  reason: "",
} as const;
const failure = { class: "usage_limit", message: "Limit", code: null, retryable: null } as const;
const error = {
  ...item,
  type: "error",
  id: TurnItemId.make("error"),
  status: "failed",
  failure,
} as const;
const nativeTask = {
  taskId: "native",
  kind: "subagent",
  childThreadId: local.childThreadId,
} as const;
const provider = { ...providerThread, pendingBackgroundTasks: [nativeTask] };
const session: OrchestrationV2ProviderSession = {
  id: ProviderSessionId.make("fixture-session"),
  providerInstanceId: run.providerInstanceId,
  driver: task.driver,
  capabilities: {} as never,
  cwd: "/workspace/project",
  status: "ready",
  model: null,
  createdAt: v2Now,
  updatedAt: v2Now,
  lastError: "Limit",
};
const snapshot = {
  state: "open",
  title: "PR",
  headBranch: "topic",
  baseBranch: "main",
  isDraft: false,
  updatedAt: null,
  syncedAt: start,
} as const;
const watched = { ...pullRequest, snapshot, watch: { ...pullRequest.watch, checksPending: true } };
const sliceProjection: OrchestrationV2ThreadProjection = {
  ...remote,
  thread: {
    ...remote.thread,
    activeProviderThreadId: provider.id,
    pullRequests: [watched],
    limitRecovery,
  },
  turnItems: [command, tool, { ...linkedTask, id: TurnItemId.make("subagent") }, link, error],
  runs: [recoveryRun],
  providerThreads: [provider],
  providerSessions: [session],
};

const changeThread = (patch: Partial<OrchestrationV2ThreadProjection["thread"]>) => ({
  ...sliceProjection,
  thread: { ...sliceProjection.thread, ...patch },
});
const changeRun = (patch: Partial<OrchestrationV2Run>) => ({
  ...sliceProjection,
  runs: [{ ...recoveryRun, ...patch }],
});
const changeAgent = (patch: Partial<OrchestrationV2Subagent>) => ({
  ...sliceProjection,
  subagents: [{ ...task, ...patch }],
});
const changeItem = (index: number, row: OrchestrationV2TurnItem) => ({
  ...sliceProjection,
  turnItems: sliceProjection.turnItems.with(index, row),
});
const changeProvider = (patch: Partial<OrchestrationV2ProviderThread>) => ({
  ...sliceProjection,
  providerThreads: [{ ...provider, ...patch }],
});
const changeTask = (
  background: NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>[number],
) => changeProvider({ pendingBackgroundTasks: [background] });
const changePullRequest = (patch: Partial<ThreadPullRequestLink>) =>
  changeThread({ pullRequests: [{ ...watched, ...patch }] });
const later = DateTime.add(v2Now, { seconds: 1 });
const anotherRun = RunId.make("other");
const anotherThread = ThreadId.make("child-again");
const anotherEnvironment = EnvironmentId.make("elsewhere");
const anotherProvider = ProviderInstanceId.make("other");

it.each([
  ["thread deletion", changeThread({ deletedAt: later })],
  ["active provider thread", changeThread({ activeProviderThreadId: null })],
  ["provider selection", changeThread({ providerInstanceId: anotherProvider })],
  ["automatic recovery", changeThread({ limitRecovery: { ...limitRecovery, autoResume: false } })],
  ["run ID", changeRun({ id: anotherRun })],
  ["run ordinal", changeRun({ ordinal: 7 })],
  ["run status", changeRun({ status: "queued" })],
  ["queue hold", changeRun({ queueHeld: true })],
  ["run recovery state", changeRun({ managedHostRecovery: { state: "recovering" } })],
  ["whether the run started", changeRun({ startedAt: null })],
  ["run completion order", changeRun({ completedAt: later })],
  ["run root node", changeRun({ rootNodeId: null })],
  ["subagent ID", changeAgent({ id: NodeId.make("other") })],
  ["subagent origin", changeAgent({ origin: "provider_native" })],
  ["subagent status", changeAgent({ status: "completed" })],
  ["subagent result presence", changeAgent({ result: "Done" })],
  ["local child", changeAgent({ childThreadId: anotherThread })],
  ["remote child presence", changeAgent({ remoteChild: undefined })],
  [
    "remote child environment",
    changeAgent({ remoteChild: { ...peer, environmentId: anotherEnvironment } }),
  ],
  ["remote child thread", changeAgent({ remoteChild: { ...peer, threadId: anotherThread } })],
  ["remote child run", changeAgent({ remoteChild: { ...peer, runId: anotherRun } })],
  ["work item ID", changeItem(0, { ...command, id: TurnItemId.make("other") })],
  ["work item type", changeItem(0, { ...command, type: "dynamic_tool", toolName: null })],
  ["work item run", changeItem(0, { ...command, runId: anotherRun })],
  ["work item status", changeItem(0, { ...command, status: "completed" })],
  [
    "work item native ID",
    changeItem(0, {
      ...command,
      nativeItemRef: { driver: task.driver, nativeId: "native", strength: "strong" },
    }),
  ],
  ["command monitor", changeItem(0, { ...command, monitor: true })],
  ["persistent tool input", changeItem(1, { ...tool, input: { persistent: true } })],
  [
    "delegation ID",
    changeItem(2, {
      ...linkedTask,
      id: TurnItemId.make("subagent"),
      subagentId: NodeId.make("other"),
    }),
  ],
  [
    "delegation origin",
    changeItem(2, { ...linkedTask, id: TurnItemId.make("subagent"), origin: "provider_native" }),
  ],
  [
    "delegation remote child",
    changeItem(2, { ...linkedTask, id: TurnItemId.make("subagent"), remoteChild: undefined }),
  ],
  [
    "delegation local child",
    changeItem(2, { ...linkedTask, id: TurnItemId.make("subagent"), childThreadId: anotherThread }),
  ],
  ["link request ID", changeItem(3, { ...link, id: TurnItemId.make("other") })],
  ["link status", changeItem(3, { ...link, linkStatus: "declined" })],
  ["error ID", changeItem(4, { ...error, id: TurnItemId.make("other") })],
  ["error status", changeItem(4, { ...error, status: "completed" })],
  ["error run", changeItem(4, { ...error, runId: anotherRun })],
  ["error node", changeItem(4, { ...error, nodeId: task.parentNodeId })],
  ["error order", changeItem(4, { ...error, ordinal: 9 })],
  ["error time", changeItem(4, { ...error, updatedAt: later })],
  ["error class", changeItem(4, { ...error, failure: { ...failure, class: "unknown" } })],
  ["error message", changeItem(4, { ...error, failure: { ...failure, message: "Other" } })],
  [
    "session's last error",
    { ...sliceProjection, providerSessions: [{ ...session, lastError: null }] },
  ],
  [
    "session's provider selection",
    { ...sliceProjection, providerSessions: [{ ...session, providerInstanceId: anotherProvider }] },
  ],
  ["provider thread ID", changeProvider({ id: ProviderThreadId.make("other") })],
  ["native task ID", changeTask({ ...nativeTask, taskId: "another" })],
  ["native task kind", changeTask({ ...nativeTask, kind: "background_task" })],
  ["native task hold", changeTask({ ...nativeTask, awaited: true })],
  ["native task child", changeTask({ ...nativeTask, childThreadId: anotherThread })],
  ["PR watch presence", changePullRequest({ watch: undefined })],
  ["PR source dismissal", changePullRequest({ source: "stack-dismissed" })],
  ["PR host", changePullRequest({ host: "other.example.test" })],
  ["PR repo", changePullRequest({ repository: "fixture/other" })],
  ["PR number", changePullRequest({ number: 2 })],
  ["PR check wait", changePullRequest({ watch: { ...watched.watch, checksPending: false } })],
  ["PR wait until", changePullRequest({ watch: { ...watched.watch, until: "merged" } })],
  ["PR merge state", changePullRequest({ snapshot: { ...snapshot, state: "merged" } })],
  ["title", changeThread({ title: "Renamed" }), true],
  ["usage", { ...sliceProjection, usageTotals: { inputTokens: 123 } }, true],
  ["pin", changeThread({ pinnedAt: later }), true],
  ["tool-call chunk", changeItem(0, { ...command, output: "new output", updatedAt: later }), true],
] satisfies ReadonlyArray<readonly [string, OrchestrationV2ThreadProjection, boolean?]>)(
  "keeps the work slice keyed to Stop inputs when %s changes",
  (_field, next, unchanged?: boolean) => {
    const source = Atom.make({ environmentId: peer.environmentId, projection: sliceProjection });
    const workAtom = composerStopWorkAtom(source);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(workAtom);
    try {
      const before = registry.get(workAtom);
      registry.set(source, { environmentId: peer.environmentId, projection: next });
      expect(Object.is(before, registry.get(workAtom))).toBe(unchanged === true);
    } finally {
      unmount();
      registry.dispose();
    }
  },
);
