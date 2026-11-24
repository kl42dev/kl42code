import "~/index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as threadTasksModule from "@t3tools/client-runtime/state/thread-tasks";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTaskStopReceiptFixtures,
  threadTasksFixtureKeys,
  threadTasksFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  EnvironmentId,
  NodeId,
  ScheduledTaskId,
  ThreadId,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopPageV1,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const testState = vi.hoisted(() => ({
  panelData: null as unknown,
  canEditSchedules: true,
  nativeChildWorkData: {
    children: [
      {
        conversationId: "omp-read-only-child",
        role: "Inspector child",
        prompt: "Review active tasks",
        canSteer: false,
        truncated: false,
        steps: [],
      },
    ],
  },
}));

vi.mock(import("./agentPanel.logic"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useWebAgentPanel: (() => testState.panelData) as never,
    useLinkedAgentPanel: (() => testState.panelData) as never,
  };
});

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        permissionAtom: (() => Atom.make(testState.canEditSchedules)) as never,
      },
    },
  };
});

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: testState.nativeChildWorkData,
    error: null,
    isPending: false,
    isSuccess: true,
    refresh: () => undefined,
  })) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu: () => undefined, closeMenu: () => undefined }),
}));

import { render } from "../../../test/render";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import {
  clearPendingThreadTaskActionsForTests,
  ThreadTasksOverrideProvider,
  type ThreadTasksOverride,
} from "../../state/threadTasks";
import { AgentPanel, LinkedAgentPanel } from "./AgentPanel";
import { openAgentTasks } from "./agentPanel.logic";
import { ChatHeader } from "./ChatHeader";

const environmentId = EnvironmentId.make("local-owner");
const threadId = ThreadId.make("thread");
const threadRef = scopeThreadRef(environmentId, threadId);

function buildStateFromFixture(fixture: {
  readonly owner: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly mode: "direct" | "linked" | "targeted";
  readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
}): ThreadTasksState {
  let state = reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId: "fixture-conn",
    owner: fixture.owner,
    mode: fixture.mode,
  });
  for (const frame of fixture.frames) {
    state = reduceThreadTasks(state, { kind: "frame", connectionId: "fixture-conn", frame });
  }
  return state;
}

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  clearPendingThreadTaskActionsForTests();
  testState.panelData = null;
  testState.canEditSchedules = true;
}

it("opens Tasks from the real header opener, focuses the heading, restores focus on close, and recovers focus on row removal", async () => {
  setup();
  let currentState = buildStateFromFixture(threadTasksFixtures.local);

  function PanelFocusHarness(props: { readonly tasksState: ThreadTasksState }) {
    const activePanel = useRightPanelStore((store) =>
      selectActiveRightPanel(store.byThreadKey, threadRef),
    );
    const override: ThreadTasksOverride = {
      getDirectState: () => props.tasksState,
      isActionAllowed: () => true,
    };
    return (
      <ThreadTasksOverrideProvider value={override}>
        <div {...workspaceAreaProps("conversation", 1)}>
          <ChatHeader
            activeThreadEnvironmentId={environmentId}
            activeThreadId={threadId}
            activeThreadTitle="Build Tasks UI"
            isServerThread
            activeProject={null}
            parentThreadLink={null}
            onOpenThread={() => undefined}
            rightPanelOpen={activePanel !== null}
            onNewThreadInProject={() => undefined}
            onOpenTasks={() => openAgentTasks(threadRef)}
          />
          <input aria-label="External draft" />
        </div>
        {activePanel === "agent" ? (
          <div {...workspaceAreaProps("panel", 2)} style={{ height: 420, width: 340 }}>
            <button
              type="button"
              onClick={() => useRightPanelStore.getState().closeSurface(threadRef, "agent")}
            >
              Close Agent
            </button>
            <AgentPanel
              threadRef={threadRef}
              config={null}
              projectPath={null}
              environmentLabel="Local"
              compactDisabled
              compactTarget={null}
              onCompact={() => undefined}
            />
          </div>
        ) : null}
      </ThreadTasksOverrideProvider>
    );
  }

  await using screen = await render(<PanelFocusHarness tasksState={currentState} />);
  const tasksOpener = screen.getByRole("button", { name: "Tasks", exact: true });
  await tasksOpener.click();

  // Renders Tasks even while Agent details are unavailable, and focuses the Tasks heading.
  const heading = screen.getByRole("heading", { name: "Tasks", exact: true });
  await expect.element(heading).toBeVisible();
  await expect.element(screen.getByText("Agent details are unavailable.")).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement).toBe(heading.element()));

  // Focus a row control, then remove that row from the cut -> focus moves to nearest remaining row.
  const removeButton = screen.getByRole("button", { name: "Remove", exact: true });
  (removeButton.element() as HTMLElement).focus();
  expect(document.activeElement).toBe(removeButton.element());

  const removedHeldState = reduceThreadTasks(currentState, {
    kind: "frame",
    connectionId: "fixture-conn",
    frame: {
      version: 1,
      epoch: currentState.cut!.epoch,
      revision: 2,
      kind: "patch",
      baseRevision: 1,
      index: 0,
      upserts: [],
      removes: [{ kind: "row", key: threadTasksFixtureKeys.held }],
    },
  });
  currentState = reduceThreadTasks(removedHeldState, {
    kind: "frame",
    connectionId: "fixture-conn",
    frame: {
      version: 1,
      epoch: currentState.cut!.epoch,
      revision: 2,
      kind: "ready",
      totalCount: currentState.cut!.rows.size - 1,
      finalChunkIndex: 0,
    },
  });
  await screen.rerender(<PanelFocusHarness tasksState={currentState} />);
  await vi.waitFor(() => {
    const active = document.activeElement as HTMLElement | null;
    expect(active?.closest("[data-task-row-key]")?.getAttribute("data-task-row-key")).toBeTruthy();
    expect(active?.closest("[data-task-row-key]")?.getAttribute("data-task-row-key")).not.toBe(
      threadTasksFixtureKeys.held,
    );
  });

  // Focus outside Tasks must NEVER be stolen when Tasks rows change.
  const externalInput = screen.getByRole("textbox", { name: "External draft" });
  (externalInput.element() as HTMLElement).focus();
  const emptiedState = buildStateFromFixture(threadTasksFixtures.idle);
  await screen.rerender(<PanelFocusHarness tasksState={emptiedState} />);
  await expect.element(screen.getByText("No running or waiting work")).toBeVisible();
  expect(document.activeElement).toBe(externalInput.element());

  // Re-focus inside Agent panel and close -> focus returns to the header Tasks opener.
  (heading.element() as HTMLElement).focus();
  await screen.getByRole("button", { name: "Close Agent", exact: true }).click();
  await expect.element(heading).not.toBeInTheDocument();
  await vi.waitFor(() => expect(document.activeElement).toBe(tasksOpener.element()));
});

it("drives direct fixtures, immediate Stop all and row actions, OMP inspector, schedule edit, and Recent stops receipts", async () => {
  setup();
  const localState = buildStateFromFixture(threadTasksFixtures.local);
  const dispatched: Array<{
    readonly selection: ThreadTaskSelectionV1;
    readonly requestId: string;
  }> = [];
  const fetchedPages: Array<unknown> = [];

  const override: ThreadTasksOverride = {
    getDirectState: () => localState,
    isActionAllowed: () => true,
    dispatchAction: async ({ selection, requestId }) => {
      dispatched.push({ selection, requestId });
      return {
        _tag: "Success",
        value: {
          version: 1,
          receipt: {
            operationId: requestId,
            revision: 1,
            selectionKind: selection.kind,
            settled: true,
            requestedAt: DateTime.makeUnsafe("2026-01-01T10:05:00Z"),
            totals: {
              accepted: 0,
              outstanding: 0,
              confirmed: 1,
              ended: 0,
              refused: 0,
              unsupported: 0,
              failed: 0,
            },
          },
        },
      };
    },
    fetchStopPage: async ({ request }) => {
      fetchedPages.push(request);
      if (request.page.kind === "targets") {
        return { _tag: "Success", value: threadTaskStopReceiptFixtures.targets };
      }
      return { _tag: "Success", value: threadTaskStopReceiptFixtures.history };
    },
  };

  await using screen = await render(
    <ThreadTasksOverrideProvider value={override}>
      <div style={{ height: 480, width: 360 }}>
        <AgentPanel
          threadRef={threadRef}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </div>
    </ThreadTasksOverrideProvider>,
    { router: "/local-owner/thread" },
  );

  // OMP nested-work scope note appears on the actionable OMP child row.
  await expect
    .element(screen.getByText("Stopping this child also stops its nested work."))
    .toBeVisible();

  // Read-only OMP child offers Inspect (opens NativeChildWorkDialog) with no Stop button.
  const ompReadOnlyRow = screen.container.querySelector<HTMLElement>(
    `[data-task-row-key="${threadTasksFixtureKeys.ompReadOnlyNativeChild}"]`,
  )!;
  expect(ompReadOnlyRow.textContent).not.toContain("Stop native child");
  const inspectButton = ompReadOnlyRow.querySelector<HTMLButtonElement>("button");
  expect(inspectButton?.textContent).toBe("Inspect");
  inspectButton!.click();
  await expect.element(page.getByText("Review active tasks")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  // Non-OMP native child has neither Inspect nor Stop.
  const nonOmpRow = screen.container.querySelector<HTMLElement>(
    `[data-task-row-key="${threadTasksFixtureKeys.nativeChild}"]`,
  )!;
  expect(nonOmpRow.querySelectorAll("button")).toHaveLength(0);

  // Stop all dispatches immediately with zero confirmation dialog.
  await screen.getByRole("button", { name: "Stop all", exact: true }).click();
  await vi.waitFor(() => expect(dispatched).toHaveLength(1));
  expect(dispatched[0]!.selection).toEqual({
    kind: "all",
    actionSetStamp: localState.cut!.stopAll!.actionSetStamp,
  });

  // Per-row exact action (OMP Stop native child) dispatches immediately with captured generation.
  await screen.getByRole("button", { name: "Stop native child", exact: true }).click();
  await vi.waitFor(() => expect(dispatched).toHaveLength(2));
  expect(dispatched[1]!.selection).toEqual({
    kind: "row",
    action: "stopNativeChild",
    locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
    expectedGeneration: (103).toString(16).padStart(64, "0"),
  });

  // Recent stops disclosure expands and fetches per-target receipt details and history.
  await screen.getByRole("button", { name: /Recent stops/ }).click();
  await screen.getByRole("button", { name: "Details", exact: true }).first().click();
  await expect
    .element(screen.getByText("Task changed before stopping. Refresh and try again."))
    .toBeVisible();
  expect(fetchedPages).toContainEqual(
    expect.objectContaining({
      threadId,
      page: expect.objectContaining({ kind: "targets" }),
    }),
  );

  // Edit schedule navigates to /settings/scheduled-tasks with environmentId and taskId.
  await screen.getByRole("button", { name: "Edit schedule", exact: true }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/scheduled-tasks");
    expect(screen.router?.state.location.search).toEqual({
      environmentId,
      taskId: ScheduledTaskId.make("schedule"),
    });
  });
});

it("renders Team Host trusted operator Stop all with withheld schedules, viewer read-only, and linked read-only connect prompt", async () => {
  setup();
  const teamHostState = buildStateFromFixture(threadTasksFixtures.teamHost);
  const viewerState = buildStateFromFixture(threadTasksFixtures.teamHostViewer);
  const linkedState = buildStateFromFixture(threadTasksFixtures.linked);
  const onConnect = vi.fn();

  const teamHostView = (state: ThreadTasksState, allowed: boolean) => (
    <ThreadTasksOverrideProvider
      value={{ getDirectState: () => state, isActionAllowed: () => allowed }}
    >
      <AgentPanel
        threadRef={threadRef}
        config={null}
        projectPath={null}
        environmentLabel="Team Host"
        compactDisabled
        compactTarget={null}
        onCompact={() => undefined}
      />
    </ThreadTasksOverrideProvider>
  );

  await using screen = await render(teamHostView(teamHostState, true));
  await expect.element(screen.getByRole("button", { name: "Stop all", exact: true })).toBeVisible();
  await expect.element(screen.getByText("Schedules are hidden on this connection.")).toBeVisible();

  // Team Host viewer has no Stop all and no action buttons.
  await screen.rerender(teamHostView(viewerState, false));
  await expect.element(screen.getByRole("button", { name: "Stop all" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Stop native child" }))
    .not.toBeInTheDocument();

  // Linked view is strictly read-only and offers Connect to manage work.
  await screen.rerender(
    <ThreadTasksOverrideProvider value={{ getLinkedState: () => linkedState }}>
      <LinkedAgentPanel
        target={{
          viaEnvironmentId: EnvironmentId.make("local-owner"),
          environmentId: EnvironmentId.make("linked-owner"),
          threadId,
          label: "Studio",
          title: "Linked thread",
        }}
        onConnect={onConnect}
        focusOnMount
      />
    </ThreadTasksOverrideProvider>,
  );
  await expect.element(screen.getByRole("button", { name: "Stop all" })).not.toBeInTheDocument();
  const connectButton = screen.getByRole("button", {
    name: "Connect to Studio to manage work",
    exact: true,
  });
  await expect.element(connectButton).toBeVisible();
  await connectButton.click();
  expect(onConnect).toHaveBeenCalledOnce();
});

it("keeps the mounted Tasks leaf cached with zero new derivations during transcript text delta updates", async () => {
  setup();
  const localState = buildStateFromFixture(threadTasksFixtures.local);
  const override: ThreadTasksOverride = {
    getDirectState: () => localState,
    isActionAllowed: () => true,
  };
  const selectSpy = vi.spyOn(threadTasksModule, "selectThreadTasks");
  using _spy = { [Symbol.dispose]: () => selectSpy.mockRestore() };

  function StreamingParent() {
    const [streamedText, setStreamedText] = useState("chunk-0");
    return (
      <ThreadTasksOverrideProvider value={override}>
        <button type="button" onClick={() => setStreamedText((value) => `${value}+delta`)}>
          Emit delta
        </button>
        <p data-testid="stream">{streamedText}</p>
        <AgentPanel
          threadRef={threadRef}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    );
  }

  await using screen = await render(<StreamingParent />);
  await expect.element(screen.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
  const initialCalls = selectSpy.mock.calls.length;
  expect(initialCalls).toBeGreaterThan(0);

  const emitButton = screen.getByRole("button", { name: "Emit delta", exact: true });
  await emitButton.click();
  await emitButton.click();
  await emitButton.click();
  await expect.element(screen.getByTestId("stream")).toHaveTextContent("chunk-0+delta+delta+delta");
  expect(selectSpy.mock.calls.length).toBe(initialCalls);
});

it("resets Recent stops history, target details, and Stop all feedback on access loss and discards late responses from an old identity (P2-1)", async () => {
  setup();
  const localState = buildStateFromFixture(threadTasksFixtures.local);
  const deniedState: ThreadTasksState = {
    owner: { environmentId, threadId },
    mode: "direct",
    connectionId: "denied-1",
    cut: null,
    sync: { kind: "unavailable", reason: "permission_denied" },
  };
  const idleState = buildStateFromFixture(threadTasksFixtures.idle);

  let resolveLateHistory!: (
    value:
      | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
      | { readonly _tag: "Failure"; readonly error: unknown },
  ) => void;
  let historyCall = 0;

  const fetchStopPage: NonNullable<ThreadTasksOverride["fetchStopPage"]> = async ({ request }) => {
    if (request.page.kind === "targets") {
      return { _tag: "Success", value: threadTaskStopReceiptFixtures.targets };
    }
    historyCall += 1;
    if (historyCall === 1) {
      return {
        _tag: "Success",
        value: {
          version: 1,
          kind: "history",
          cursor: "page-2",
          receipts: [
            {
              operationId: "11111111-1111-4111-8111-111111111111",
              revision: 1,
              requestedAt: DateTime.makeUnsafe("2026-01-01T09:00:00Z"),
              selectionKind: "row",
              settled: true,
              totals: {
                accepted: 0,
                outstanding: 0,
                confirmed: 5,
                ended: 0,
                refused: 0,
                unsupported: 0,
                failed: 0,
              },
            },
          ],
        },
      };
    }
    return new Promise((resolve) => {
      resolveLateHistory = resolve;
    });
  };

  const renderPanel = (
    tasksState: ThreadTasksState,
    access: {
      readonly readable: boolean;
      readonly accessKey: string | null;
      readonly actionsSupported: boolean;
    },
  ) => (
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => tasksState,
        getReadAccess: () => access,
        isActionAllowed: () => access.actionsSupported,
        dispatchAction: async () => ({
          _tag: "Success",
          value: {
            version: 1,
            receipt: threadTaskStopReceiptFixtures.history.receipts[0],
          },
        }),
        fetchStopPage,
      }}
    >
      <AgentPanel
        threadRef={threadRef}
        config={null}
        projectPath={null}
        environmentLabel="Local"
        compactDisabled
        compactTarget={null}
        onCompact={() => undefined}
      />
    </ThreadTasksOverrideProvider>
  );

  await using screen = await render(
    renderPanel(localState, { readable: true, accessKey: "op-session-1", actionsSupported: true }),
  );

  // Trigger Stop all so immediate feedback is rendered.
  await screen.getByRole("button", { name: "Stop all", exact: true }).click();
  await expect.element(screen.getByText(/1 refused/)).toBeVisible();

  // Open Recent stops, load history page 1 and target details.
  await screen.getByRole("button", { name: /Recent stops/ }).click();
  await screen.getByRole("button", { name: "Load history", exact: true }).click();
  await expect.element(screen.getByText(/5 confirmed/)).toBeVisible();

  const detailsButtons = screen.getByRole("button", { name: "Details", exact: true }).elements();
  (detailsButtons[0] as HTMLElement).click();
  await expect
    .element(screen.getByText("Task changed before stopping. Refresh and try again."))
    .toBeVisible();

  // Start loading page 2 and leave it in flight.
  await screen.getByRole("button", { name: "Load earlier stops", exact: true }).click();
  expect(historyCall).toBe(2);

  // Revoke read access while the panel stays open.
  await screen.rerender(
    renderPanel(deniedState, { readable: false, accessKey: null, actionsSupported: false }),
  );

  // Old history, target details, Stop all feedback, and Recent stops disclosure MUST disappear immediately.
  expect(screen.getByText(/5 confirmed/).query()).toBeNull();
  expect(
    screen.getByText("Task changed before stopping. Refresh and try again.").query(),
  ).toBeNull();
  expect(screen.getByText(/1 refused/).query()).toBeNull();
  expect(screen.getByRole("button", { name: /Recent stops/ }).query()).toBeNull();

  // Resolve the late in-flight history page from the old operator identity after revocation.
  resolveLateHistory({
    _tag: "Success",
    value: {
      version: 1,
      kind: "history",
      receipts: [
        {
          operationId: "22222222-2222-4222-8222-222222222222",
          revision: 1,
          requestedAt: DateTime.makeUnsafe("2026-01-01T08:00:00Z"),
          selectionKind: "row",
          settled: true,
          totals: {
            accepted: 0,
            outstanding: 0,
            confirmed: 7,
            ended: 0,
            refused: 0,
            unsupported: 0,
            failed: 0,
          },
        },
      ],
    },
  });

  // Reconnect under a new, downgraded viewer identity with an idle cut; late data from op-session-1 must not appear.
  await screen.rerender(
    renderPanel(idleState, {
      readable: true,
      accessKey: "viewer-session-2",
      actionsSupported: false,
    }),
  );
  await screen.getByRole("button", { name: "Recent stops", exact: true }).click();
  await expect.element(screen.getByText("No recent stops recorded.")).toBeVisible();
  expect(screen.getByText(/7 confirmed/).query()).toBeNull();
  expect(screen.getByText(/5 confirmed/).query()).toBeNull();
});

it("windows large Tasks inventories instead of mounting every row into the DOM (P2-3)", async () => {
  setup();
  const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
  const rows = Array.from({ length: 80 }, (_, index) => {
    const key = (index + 1).toString(16).padStart(64, "0");
    return {
      kind: "row" as const,
      row: {
        key,
        kind: "background" as const,
        work: "command" as const,
        status: "running" as const,
        title: `Background worker ${index}`,
        control: {
          kind: "row" as const,
          action: "stopBackgroundCommand" as const,
          locator: { kind: "registration" as const, registrationKey: `cmd-${index}` },
          expectedGeneration: (index + 1000).toString(16).padStart(64, "0"),
        },
      },
    };
  });
  const largeState = buildStateFromFixture({
    owner: { environmentId, threadId },
    mode: "direct",
    frames: [
      {
        version: 1,
        kind: "reset",
        epoch,
        revision: 1,
        ownerAvailability: "complete",
        totalCount: rows.length,
      },
      { version: 1, kind: "rows", epoch, revision: 1, index: 0, entries: rows },
      {
        version: 1,
        kind: "ready",
        epoch,
        revision: 1,
        totalCount: rows.length,
        finalChunkIndex: 0,
      },
    ],
  });

  await using screen = await render(
    <div style={{ height: 420, width: 380, display: "flex", flexDirection: "column" }}>
      <ThreadTasksOverrideProvider
        value={{
          getDirectState: () => largeState,
          isActionAllowed: () => true,
        }}
      >
        <AgentPanel
          threadRef={threadRef}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    </div>,
  );

  await expect.element(screen.getByText("Background worker 0")).toBeVisible();
  const mountedRows = screen.container.querySelectorAll("[data-task-row-key]").length;
  expect(mountedRows).toBeGreaterThan(0);
  expect(mountedRows).toBeLessThan(40);

  // A receipt-only revision keeps unaffected row DOM nodes and stable row inputs intact.
  const firstRowNodeBefore = screen.container.querySelector(
    `[data-task-row-key="${(1).toString(16).padStart(64, "0")}"]`,
  );
  const receiptOnlyPatch = reduceThreadTasks(largeState, {
    kind: "frame",
    connectionId: "fixture-conn",
    frame: {
      version: 1,
      epoch,
      revision: 2,
      kind: "patch",
      baseRevision: 1,
      index: 0,
      upserts: [
        {
          kind: "receipt",
          receipt: threadTaskStopReceiptFixtures.history.receipts[0],
        },
      ],
      removes: [],
    },
  });
  const receiptOnlyReady = reduceThreadTasks(receiptOnlyPatch, {
    kind: "frame",
    connectionId: "fixture-conn",
    frame: {
      version: 1,
      epoch,
      revision: 2,
      kind: "ready",
      totalCount: rows.length,
      finalChunkIndex: 0,
    },
  });
  await screen.rerender(
    <div style={{ height: 420, width: 380, display: "flex", flexDirection: "column" }}>
      <ThreadTasksOverrideProvider
        value={{
          getDirectState: () => receiptOnlyReady,
          isActionAllowed: () => true,
        }}
      >
        <AgentPanel
          threadRef={threadRef}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    </div>,
  );
  await expect.element(screen.getByRole("button", { name: "Recent stops (1)" })).toBeVisible();
  expect(
    screen.container.querySelector(`[data-task-row-key="${(1).toString(16).padStart(64, "0")}"]`),
  ).toBe(firstRowNodeBefore);
  expect(screen.container.querySelectorAll("[data-task-row-key]").length).toBeLessThan(40);
});

it("gates LinkedAgentPanel Tasks reads on explicit visibility (P2-3)", async () => {
  setup();
  const linkedState = buildStateFromFixture(threadTasksFixtures.linked);
  const getLinkedState = vi.fn(() => linkedState);
  const linkedTarget = {
    viaEnvironmentId: EnvironmentId.make("local-owner"),
    environmentId: EnvironmentId.make("linked-owner"),
    threadId,
    label: "Studio",
    title: "Linked thread",
  };

  await using screen = await render(
    <ThreadTasksOverrideProvider value={{ getLinkedState }}>
      <LinkedAgentPanel target={linkedTarget} onConnect={() => undefined} visible={false} />
    </ThreadTasksOverrideProvider>,
  );
  expect(getLinkedState).not.toHaveBeenCalled();

  await screen.rerender(
    <ThreadTasksOverrideProvider value={{ getLinkedState }}>
      <LinkedAgentPanel target={linkedTarget} onConnect={() => undefined} visible />
    </ThreadTasksOverrideProvider>,
  );
  expect(getLinkedState).toHaveBeenCalled();
  await expect.element(screen.getByText("Read-only view of work on Studio.")).toBeVisible();
});
