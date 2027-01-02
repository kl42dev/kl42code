import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { RunStopPresentation } from "@t3tools/client-runtime/state/thread-execution";
import {
  reduceThreadTasksFixture,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTaskStopReceiptFixtures,
  threadTasksFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  EnvironmentId,
  RunId,
  ThreadId,
  type ServerConfig,
  type ThreadTaskGeneration,
  type ThreadTaskSelectionV1,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  childThreadInputs: [] as EnvironmentThreadShell[],
  switchRef: (async () => undefined) as (input: unknown) => Promise<unknown>,
  runStop: null as RunStopPresentation | null,
  legacyForceStopPermitted: false,
  serverConfigs: new Map<EnvironmentId, ServerConfig>(),
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => ({})) as never,
  useAcknowledgeThreadWoke: (() => () => undefined) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useChildThreadInputs: (() => state.childThreadInputs) as never,
  useServerConfigs: (() => state.serverConfigs) as never,
}));

vi.mock(import("../../state/threads"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      runStopAtom: (() => Atom.make(state.runStop)) as never,
    },
  };
});

vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      forceStopThread: {
        ...actual.orchestrationEnvironment.forceStopThread,
        permissionAtom: (() => Atom.make(state.legacyForceStopPermitted)) as never,
      },
    },
  };
});

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  clearPendingThreadTaskActionsForTests,
  ThreadTasksOverrideProvider,
  type ThreadTasksOverride,
} from "../../state/threadTasks";
import { ToastProvider } from "../ui/toast";
import { useThreadLifecycle } from "./useThreadLifecycle";

const environmentId = EnvironmentId.make("environment:test");

function setup() {
  clearPendingThreadTaskActionsForTests();
  state.childThreadInputs = [];
  state.switchRef = async () => undefined;
  state.runStop = null;
  state.legacyForceStopPermitted = false;
  state.serverConfigs = new Map();
}

function threadInput(threadId: string, branch: string) {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  const thread = { id: ref.threadId, environmentId, branch, worktreePath: null };
  return {
    routeThreadKey: scopedThreadKey(ref),
    activeThread: thread as EnvironmentThreadShell,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: { threadBranch: branch, currentBranch: "main" },
  };
}

type ThreadInput = ReturnType<typeof threadInput>;

it.each([
  { remote: false, approval: false, link: "Open question" },
  { remote: true, approval: false, link: "Open question" },
  { remote: true, approval: false, link: "Child" },
  { remote: true, approval: true, link: "Open approval" },
])("opens the child in its environment ($remote, $link)", async ({ remote, approval, link }) => {
  setup();
  const parent = threadInput("parent", "main");
  const childEnvironmentId = remote ? EnvironmentId.make("remote") : environmentId;
  state.childThreadInputs = [
    {
      id: ThreadId.make("child"),
      environmentId: childEnvironmentId,
      title: "Child",
      hasPendingApprovals: approval,
      lineage: { sideChat: false },
    } as EnvironmentThreadShell,
  ];
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
    />,
    { router: "/environment:test/parent" },
  );
  await screen.getByRole("button", { name: link, exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(childEnvironmentId)}/child`,
    ),
  );
});

it.each(["Resume", "Clear"])(
  "sends the goal %s command with the thread’s access",
  async (label) => {
    setup();
    const base = threadInput("goal", "main");
    const thread = {
      ...base,
      activeThread: {
        ...base.activeThread,
        runtimeMode: "approval-required",
        goal: { objective: "Finish the work", status: "paused" },
      },
    } as ThreadInput;
    const dispatch = vi.fn(async () => ({ _tag: "Success" }));
    state.switchRef = dispatch;
    await using screen = await render(
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />,
    );
    await screen.getByRole("button", { name: label, exact: true }).click();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ expectedRuntimeMode: "approval-required" }),
      }),
    );
  },
);

function RestoreBranchHarness(props: {
  readonly thread: ThreadInput;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly refreshGitStatus: () => void;
  readonly focusComposer: () => void;
  readonly serverConfig?: ServerConfig | null;
  readonly forceStopProvenGeneration?: ThreadTaskGeneration | null;
}) {
  const lifecycle = useThreadLifecycle({
    ...props.thread,
    environmentId,
    currentRouteThreadKeyRef: props.currentRouteThreadKeyRef,
    canOperateThread: true,
    clientSettingsHydrated: true,
    activeThreadShell: props.thread.activeThread,
    activeProject: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: (props.serverConfig ?? null) as never,
    runtimeMode: "full-access" as never,
    isWorking: false,
    runIsLive: false,
    pendingBackgroundTasks: [{ taskId: "background-command", kind: "command" }] as never,
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: props.refreshGitStatus },
    nowMinute: "",
    composerRef: {
      current: {
        focusAtEnd: props.focusComposer,
        getSendContext: () => ({ providerAvailable: true, interactionMode: "default" }),
      },
    } as never,
    composerDraftTarget: { kind: "thread", ref: props.thread.activeThreadRef } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: () => undefined,
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: () => undefined,
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
    releaseSentInteractionMode: () => {},
    ...(props.forceStopProvenGeneration === undefined
      ? {}
      : { forceStopProvenGeneration: props.forceStopProvenGeneration }),
  });
  return (
    <>
      {lifecycle.childInputNow?.description}
      {lifecycle.childInputNow?.actions}
      {lifecycle.attentionNow && lifecycle.attentionNow !== lifecycle.childInputNow ? (
        <section aria-label="Run stop banner">
          <div>{lifecycle.attentionNow.title}</div>
          <div>{lifecycle.attentionNow.description}</div>
          <div>{lifecycle.attentionNow.actions}</div>
        </section>
      ) : null}
      {lifecycle.goalNow?.actions}
      {lifecycle.workNow?.actions}
      <button
        type="button"
        disabled={lifecycle.isRestoringThreadBranch}
        onClick={lifecycle.handleSwitchCheckoutToThreadStable}
      >
        {lifecycle.isRestoringThreadBranch ? "Restoring..." : "Restore branch"}
      </button>
    </>
  );
}

it.each(["a", "b", "navigation"] as const)(
  "isolates restore completion and queued focus for %s",
  async (scenario) => {
    const first = scenario === "b" ? "b" : "a";
    setup();
    const completions: Array<(result: unknown) => void> = [];
    const switchRef = vi.fn(() => new Promise<unknown>((resolve) => completions.push(resolve)));
    state.switchRef = switchRef;
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const refreshGitStatus = vi.fn();
    const focusComposer = vi.fn();
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={refreshGitStatus}
        focusComposer={focusComposer}
      />
    );
    await using screen = await render(harness(threadA));
    const focusFrames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      focusFrames.push(callback);
      return 0;
    });

    await page.getByRole("button", { name: "Restore branch" }).click();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    await page.getByRole("button", { name: "Restore branch" }).click();
    expect(switchRef).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { cwd: "/repo", refName: "feature-b" } }),
    );

    // Back on thread A, its own restore is still pending, so it can't start a second one.
    currentRouteThreadKeyRef.current = threadA.routeThreadKey;
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));

    const completed = first === "a" ? threadA : threadB;
    const pending = first === "a" ? threadB : threadA;
    currentRouteThreadKeyRef.current = pending.routeThreadKey;
    await screen.rerender(harness(pending));
    completions[first === "a" ? 0 : 1]!({
      _tag: "Success",
      value: { refName: completed.localCheckoutBranchMismatch.threadBranch },
    });
    await vi.waitFor(() => expect(refreshGitStatus).toHaveBeenCalledOnce());
    expect(focusComposer).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(switchRef).toHaveBeenCalledTimes(2);

    completions[first === "a" ? 1 : 0]!({
      _tag: "Success",
      value: { refName: pending.localCheckoutBranchMismatch.threadBranch },
    });
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    expect(refreshGitStatus).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
    expect(focusFrames).toHaveLength(1);
    if (scenario === "navigation") {
      currentRouteThreadKeyRef.current = completed.routeThreadKey;
      await screen.rerender(harness(completed));
    }
    focusFrames[0]!(0);
    expect(focusComposer).toHaveBeenCalledTimes(scenario === "navigation" ? 0 : 1);
  },
);

it.each(["Success", "Failure"] as const)(
  "keeps background stop requests per thread after %s",
  async (outcome) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    await screen.rerender(harness(threadB));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    completions[0]!(
      outcome === "Success"
        ? { _tag: "Success", value: undefined }
        : { _tag: "Failure", cause: Cause.fail(new Error("stop failed")) },
    );
    if (outcome === "Success") {
      await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    } else {
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    }
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    expect(state.switchRef).toHaveBeenCalledTimes(2);
    completions[1]!({ _tag: "Success", value: undefined });
  },
);

function buildTasksState(input: {
  readonly threadId: ThreadId;
  readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
}): ThreadTasksState {
  return reduceThreadTasksFixture(
    { owner: { environmentId, threadId: input.threadId }, mode: "targeted", frames: input.frames },
    "force-conn",
    `override:${environmentId}`,
  );
}

it("dispatches exact Force stop from the unresponsive run banner, surfaces stale refusal reasons, hides Force stop without an exact handle, and preserves legacy Force stop without threadTaskActionsV1 (P2-5)", async () => {
  setup();
  const thread = threadInput("force-thread", "main");
  const stuckRunId = RunId.make("stuck-run-1");
  const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
  const key = (n: number) => n.toString(16).padStart(64, "0");

  state.runStop = {
    state: "unresponsive",
    runId: stuckRunId,
    requestedAt: "2026-01-01T10:00:00Z",
    background: false,
  };
  state.legacyForceStopPermitted = true;

  const exactConfig = {
    environment: {
      capabilities: {
        threadTasksV1: true,
        threadTaskActionsV1: true,
        threadForceStop: true,
      },
    },
  } as unknown as ServerConfig;
  const legacyConfig = {
    environment: {
      capabilities: {
        threadForceStop: true,
      },
    },
  } as unknown as ServerConfig;
  state.serverConfigs = new Map([[environmentId, exactConfig]]);

  const forceTasksState = buildTasksState({
    threadId: thread.activeThreadId,
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: 1,
      },
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "rows",
        index: 0,
        entries: [
          {
            kind: "row",
            row: {
              key: key(1),
              kind: "run",
              status: "unresponsive",
              title: "Stuck turn",
              control: {
                kind: "row",
                action: "forceStop",
                locator: { kind: "run", runId: stuckRunId },
                expectedGeneration: key(901),
              },
            },
          },
        ],
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 1, finalChunkIndex: 0 },
    ],
  });
  const idleTasksState = buildTasksState({
    threadId: thread.activeThreadId,
    frames: threadTasksFixtures.idle.frames,
  });

  const dispatchedExact: Array<ThreadTaskSelectionV1> = [];
  const legacyCalls: Array<unknown> = [];
  state.switchRef = vi.fn(async (input) => {
    legacyCalls.push(input);
    return {
      _tag: "Success",
      value: { outcome: "stopped", sharedWithThreadIds: [] },
    };
  });

  const getTargetedState = vi.fn((tasksState: ThreadTasksState) => tasksState);
  const makeOverride = (tasksState: ThreadTasksState): ThreadTasksOverride => ({
    getTargetedState: () => getTargetedState(tasksState),
    isActionAllowed: () => true,
    dispatchAction: async (input) => {
      dispatchedExact.push(input.selection);
      return {
        _tag: "Success",
        value: {
          version: 1,
          receipt: {
            operationId: input.requestId,
            revision: 1,
            requestedAt: DateTime.makeUnsafe("2026-01-01T10:05:00Z"),
            selectionKind: "row",
            settled: true,
            totals: {
              accepted: 0,
              outstanding: 0,
              confirmed: 0,
              ended: 0,
              refused: 1,
              unsupported: 0,
              failed: 0,
            },
          },
        },
      };
    },
    fetchStopPage: async ({ request }) =>
      request.page.kind === "targets"
        ? {
            _tag: "Success",
            value: {
              version: 1,
              kind: "targets",
              operationId: request.page.operationId,
              revision: 2,
              targets: [
                {
                  ordinal: 0,
                  rowKey: key(1),
                  action: "forceStop",
                  expectedGeneration: key(901),
                  outcome: { state: "refused", reason: "stale_generation" },
                },
              ],
            },
          }
        : { _tag: "Success", value: threadTaskStopReceiptFixtures.history },
  });

  const renderBanner = (
    serverConfig: ServerConfig,
    tasksState: ThreadTasksState,
    forceStopProvenGeneration?: ThreadTaskGeneration | null,
  ) => (
    <AppAtomRegistryProvider>
      <ToastProvider timeout={0}>
        <ThreadTasksOverrideProvider value={makeOverride(tasksState)}>
          <RestoreBranchHarness
            thread={thread}
            currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
            refreshGitStatus={() => undefined}
            focusComposer={() => undefined}
            serverConfig={serverConfig}
            {...(forceStopProvenGeneration === undefined ? {} : { forceStopProvenGeneration })}
          />
        </ThreadTasksOverrideProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>
  );

  // Without a same-observation generation proof, even an exact-capable server mounts no targeted Tasks stream and keeps legacy Force stop.
  await using screen = await render(renderBanner(exactConfig, forceTasksState));
  await expect.element(screen.getByText("Agent not responding to Stop")).toBeVisible();
  expect(getTargetedState).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Force stop", exact: true }).click();
  expect(dispatchedExact).toHaveLength(0);
  expect(legacyCalls).toHaveLength(1);
  legacyCalls.length = 0;

  // With a matching generation proof, dispatches exact Force stop immediately without confirmation.
  await screen.rerender(
    renderBanner(exactConfig, forceTasksState, key(901) as ThreadTaskGeneration),
  );
  const forceButton = screen.getByRole("button", { name: "Force stop", exact: true });
  await expect.element(forceButton).toBeVisible();
  await forceButton.click();

  expect(page.getByRole("alertdialog").query()).toBeNull();
  expect(dispatchedExact).toEqual([
    {
      kind: "row",
      action: "forceStop",
      locator: { kind: "run", runId: stuckRunId },
      expectedGeneration: key(901),
    },
  ]);
  expect(legacyCalls).toHaveLength(0);
  await expect
    .element(page.getByText("Task changed before stopping. Refresh and try again."))
    .toBeVisible();

  // Mismatched A->B generation proof MUST hide Force stop (no legacy fallback).
  await screen.rerender(
    renderBanner(exactConfig, forceTasksState, key(902) as ThreadTaskGeneration),
  );
  expect(screen.getByRole("button", { name: "Force stop", exact: true }).query()).toBeNull();

  // Enabled server with generation proof and no matching exact forceStop handle MUST hide Force stop (no legacy fallback).
  await screen.rerender(
    renderBanner(exactConfig, idleTasksState, key(901) as ThreadTaskGeneration),
  );
  expect(screen.getByRole("button", { name: "Force stop", exact: true }).query()).toBeNull();

  // Absent threadTaskActionsV1 preserves the legacy run-bound forceStopThread path.
  state.serverConfigs = new Map([[environmentId, legacyConfig]]);
  await screen.rerender(renderBanner(legacyConfig, idleTasksState));
  const legacyForceButton = screen.getByRole("button", { name: "Force stop", exact: true });
  await expect.element(legacyForceButton).toBeVisible();
  await legacyForceButton.click();
  expect(legacyCalls).toEqual([
    {
      environmentId,
      input: { threadId: thread.activeThreadId, runId: stuckRunId },
    },
  ]);
});
