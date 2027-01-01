import "~/index.css";
import * as DateTime from "effect/DateTime";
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
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type ThreadTaskGeneration,
  type ThreadTaskSelectionV1,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import type {
  ThreadRoster,
  ThreadRosterAccess,
  ThreadRosterLink,
} from "@t3tools/client-runtime/state/thread-roster";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  commandImpl: null as ((input: unknown, command?: unknown) => Promise<unknown>) | null,
  commandCalls: [] as Array<{ readonly command: unknown; readonly input: unknown }>,
  confirmDialogSpy: vi.fn((..._args: unknown[]) => Promise.resolve(true)),
  relatedShells: [] as unknown[],
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
  nativeChildWork: null as unknown,
  nativeChildWorkListeners: new Set<() => void>(),
  refreshNativeChildWork: vi.fn(),
  atomValue: false as unknown,
  atomResolver: null as ((atom: unknown) => unknown) | null,
  useRealAtomValue: false,
  roster: null as ThreadRoster | null,
  rosterAccess: "unsupported" as ThreadRosterAccess,
  rosterEdits: [] as Array<{
    readonly change: unknown;
    readonly environmentId: string;
    readonly threadId: string;
  }>,
  saveRosterEdit: () => Promise.resolve(true),
  /** Live shells by thread id, for the roster derived when `roster` is null. */
  rosterShells: new Map<string, unknown>(),
  hiddenKeys: new Set<string>(),
  linkedEnvironments: new Map<string, string>(),
  visibleShells: [] as unknown[],
}));

vi.mock(import("../../state/threadRoster"), async () => {
  const { useState } = await import("react");
  const { deriveThreadRoster } = await import("@t3tools/client-runtime/state/thread-roster");
  return {
    useThreadRoster: (ref) =>
      state.roster ??
      (state.projection === null
        ? null
        : deriveThreadRoster({
            environmentId: ref.environmentId,
            projection: state.projection as never,
            shellOf: (target) => (state.rosterShells.get(target.threadId) ?? null) as never,
          })),
    useThreadRosterAccess: () => state.rosterAccess,
    useThreadLaunchedFrom: () => null,
    useEditThreadRoster: (ref) => {
      const [pending, setPending] = useState(false);
      return {
        edit: async (change) => {
          state.rosterEdits.push({ change, ...ref });
          setPending(true);
          const saved = await state.saveRosterEdit();
          setPending(false);
          return saved;
        },
        pending,
      };
    },
  };
});
vi.mock(import("../../state/queries"), async (original) => ({
  ...(await original()),
  useThreadSearch: (() => ({ matches: [], query: "", isPending: false, failed: false })) as never,
}));

vi.mock(import("../../confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: ((
    ...args: Parameters<typeof import("../../confirmDialog").requestConfirmDialog>
  ) => state.confirmDialogSpy(...args)) as never,
}));

vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.nativeChildWorkListeners.add(listener);
    return () => {
      state.nativeChildWorkListeners.delete(listener);
    };
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: unknown) => {
      const nativeChildWork = useSyncExternalStore(subscribe, () => state.nativeChildWork);
      return nativeChildWork !== null
        ? {
            data: nativeChildWork,
            error: null,
            isSuccess: true,
            isPending: false,
            refresh: state.refreshNativeChildWork,
          }
        : atom === null
          ? { data: null, isSuccess: false, isPending: false }
          : { data: state.threadTitles, isSuccess: true, isPending: false };
    }) as never,
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) => {
      if (state.atomResolver !== null) {
        const resolved = state.atomResolver(atom);
        if (resolved !== undefined) return resolved;
      }
      return state.useRealAtomValue ? actual.useAtomValue(atom as never) : state.atomValue;
    }) as never,
  };
});

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShell: (() => null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadOutline: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useVisibleThreadShells: (() => state.visibleShells) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => state.hiddenKeys) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: (() => null) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => state.linkedEnvironments) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => async (input: unknown) => {
    state.commandCalls.push({ command, input });
    return state.commandImpl !== null
      ? state.commandImpl(input, command)
      : state.commandSucceeds
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail(new Error("Connection lost")));
  }) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import {
  clearPendingThreadTaskActionsForTests,
  ThreadTasksOverrideProvider,
  type ThreadTasksOverride,
} from "../../state/threadTasks";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ScrollArea } from "../ui/scroll-area";
import { ToastProvider } from "../ui/toast";
import { NativeChildWorkDialog } from "./NativeChildWorkDialog";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  clearPendingThreadTaskActionsForTests();
  state.commandSucceeds = false;
  state.commandImpl = null;
  state.commandCalls = [];
  state.confirmDialogSpy.mockClear();
  state.relatedShells = [];
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
  state.nativeChildWork = null;
  state.nativeChildWorkListeners.clear();
  state.refreshNativeChildWork = vi.fn();
  state.atomValue = false;
  state.atomResolver = null;
  state.useRealAtomValue = false;
  state.roster = null;
  state.rosterAccess = "unsupported";
  state.rosterEdits = [];
  state.saveRosterEdit = () => Promise.resolve(true);
  state.rosterShells = new Map();
  state.hiddenKeys = new Set();
  state.linkedEnvironments = new Map();
  state.visibleShells = [];
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("reports a rejected %s command and clears the busy state", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
  );

  if (action === "merge") {
    await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
  } else {
    await screen.getByRole("button", { name: "More thread actions" }).click();
    await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
  }

  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByRole("button", {
        name: action === "merge" ? "Merge back to source conversation" : "More thread actions",
      }),
    )
    .toBeEnabled();
});

it.each([
  ["merge", "Could not merge back"],
  ["disconnect", "Could not disconnect agent session"],
])("clears the previous %s error after a successful retry", async (action, title) => {
  setup();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats
      />
    </ToastProvider>,
    { router: "/environment/fork" },
  );

  const runAction = async () => {
    if (action === "merge") {
      await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
    } else {
      await screen.getByRole("button", { name: "More thread actions" }).click();
      await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
    }
  };

  await runAction();
  await expect.element(page.getByText(title, { exact: true })).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");

  state.commandSucceeds = true;
  await runAction();

  await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(
      action === "merge" ? "/environment/source" : "/environment/fork",
    );
  });
  if (action === "disconnect") {
    await expect.element(screen.getByRole("button", { name: "More thread actions" })).toBeEnabled();
  }
});

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

it("shows a lineage thread's full title in its tooltip", async () => {
  setup();
  const longTitle = "Compare the lineage tooltip against a title that the row truncates";
  const sourceThread = {
    ...(state.projection as { thread: Record<string, unknown> }).thread,
    id: "source",
    title: longTitle,
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  state.relatedShells = [sourceThread];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a side chat's full title in its tooltip", async () => {
  setup();
  const longTitle = "Side chat question with a title that the side chat row truncates";
  state.relatedShells = [
    {
      id: "side",
      title: longTitle,
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
        sideChat: true,
      },
    },
  ];
  await using _screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage={false}
      showSideChats
    />,
  );

  await userEvent.hover(page.getByText(longTitle, { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
});

it("shows a remote subagent's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Investigate a remote subagent issue across linked environments";
  const remoteEnvId = EnvironmentId.make("remote-env");
  const remoteThreadId = ThreadId.make("remote-thread");
  const now = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "provider",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: longTitle,
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: remoteEnvId,
          threadId: remoteThreadId,
          label: "Remote VM with a long machine name in the office",
        },
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320 }}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </div>,
    { router: "/environment/fork" },
  );

  // A finished remote task sits with the other finished agents, not in its own list.
  await expect
    .element(screen.getByRole("button", { name: new RegExp(longTitle) }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  // A long environment label must not squeeze the title out of the row.
  expect(
    page.getByText(longTitle, { exact: true }).element().getBoundingClientRect().width,
  ).toBeGreaterThan(0);
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  // This client is not connected there, so the row reads the thread through this environment.
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Read the thread on Remote VM with a long machine name in the office",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("explains why Merge back is unavailable before the fork completes a run", async () => {
  setup();
  state.projection = { ...(state.projection as Record<string, unknown>), runs: [] };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const mergeBack = screen.getByRole("button", { name: "Merge back to source conversation" });
  await userEvent.hover(mergeBack);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
      "Complete a run in this fork before merging it back",
    ),
  );

  state.commandSucceeds = true;
  await mergeBack.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("shows a delegated-from thread's full title in its tooltip even when its environment is unavailable", async () => {
  setup();
  const longTitle = "Parent task delegated from another machine that has a long description";
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      ...(state.projection as { thread: Record<string, unknown> }).thread,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-env"),
        threadId: ThreadId.make("parent-thread"),
        title: longTitle,
      },
    },
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
    { router: "/environment/fork" },
  );

  const row = screen.getByRole("button", { name: new RegExp(longTitle) });
  await userEvent.hover(row);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longTitle),
  );
  expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
    "Delegated from a linked environment. Connect to it to open the parent thread.",
  );

  await row.click({ force: true });
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("hides a deleted fork and keeps unloaded and archived forks with their current titles", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.threadTitles = { "unloaded-fork": "Unloaded fork", "archived-fork": "Archived fork" };
  state.archivedThreads = [
    {
      ...projection.thread,
      id: ThreadId.make("archived-fork"),
      title: "Old archived title",
      archivedAt: projection.thread.updatedAt,
      lineage: { parentThreadId: projection.thread.id, relationshipToParent: "fork" },
    },
  ];
  state.projection = {
    ...projection,
    contextTransfers: ["deleted-fork", "unloaded-fork", "archived-fork"].map((id) => ({
      sourceThreadId: projection.thread.id,
      targetThreadId: ThreadId.make(id),
      status: "pending",
    })),
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await expect.element(screen.getByText("Unloaded fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Archived fork", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("deleted-fork", { exact: true })).not.toBeInTheDocument();
});

it.each([1, 18])("continues scrolling the panel past a list of %i subagents", async (count) => {
  setup();
  const projection = makeThreadProjectionFixture();
  state.projection = projection;
  state.relatedShells = Array.from({ length: count }, (_, index) => ({
    id: ThreadId.make(`subagent-${index}`),
    title: `Subagent ${index}`,
    forkedFrom: null,
    lineage: { parentThreadId: projection.thread.id, relationshipToParent: "subagent" },
    activityRunStatus: "running",
    status: "running",
  }));
  await using screen = await render(
    <div data-testid="panel" style={{ height: 320, width: 280 }}>
      <ScrollArea>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats
        />
        <div style={{ height: 600 }} />
      </ScrollArea>
    </div>,
  );
  if (count > 6) {
    await screen.getByRole("button", { name: "Show 12 more" }).click();
    await expect.element(screen.getByText("Subagent 17", { exact: true })).toBeInTheDocument();
  }
  const list = screen.getByRole("list", { name: "Related threads" }).element();
  const viewport = screen
    .getByTestId("panel")
    .element()
    .querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
  list.scrollTop = list.scrollHeight;
  if (count > 6) expect(list.scrollTop).toBeGreaterThan(0);
  viewport.scrollTop = 0;
  await userEvent.wheel(list, { delta: { y: 300 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
});

function buildTasksFixtureState(fixture: {
  readonly owner: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly mode: "direct" | "linked" | "targeted";
  readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
}): ThreadTasksState {
  return reduceThreadTasksFixture(
    fixture,
    "fixture-conn",
    `override:${fixture.owner.environmentId}`,
  );
}

it("dispatches NativeChildWorkDialog base Stop immediately without confirmation and stays usable while steering", async () => {
  setup();
  const subagentId = NodeId.make("omp-native-child");
  const localEnv = EnvironmentId.make("local-owner");
  const localThread = ThreadId.make("thread");
  const tasksState = buildTasksFixtureState(threadTasksFixtures.local);

  const steerPermAtom = orchestrationEnvironment.steerNativeChild.permissionAtom(localEnv);
  state.useRealAtomValue = true;
  state.atomResolver = (atom) => (atom === steerPermAtom ? true : undefined);
  state.nativeChildWork = {
    children: [
      {
        conversationId: "omp-native-child",
        role: "OMP subagent",
        prompt: "Inspect repo",
        canSteer: true,
        truncated: false,
        steps: [],
      },
    ],
  };

  let finishSteer!: (value: unknown) => void;
  state.commandImpl = (_input, command) => {
    if (command === orchestrationEnvironment.steerNativeChild) {
      return new Promise((resolve) => {
        finishSteer = resolve;
      });
    }
    return Promise.resolve(AsyncResult.success(undefined));
  };

  const dispatched: Array<ThreadTaskSelectionV1> = [];
  const getTargetedState = vi.fn(() => tasksState);
  const override: ThreadTasksOverride = {
    supportsActions: true,
    getTargetedState,
    isActionAllowed: () => true,
    dispatchAction: async (input) => {
      dispatched.push(input.selection);
      return {
        _tag: "Success",
        value: { version: 1, receipt: threadTaskStopReceiptFixtures.history.receipts[0] },
      };
    },
  };

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider value={override}>
        <NativeChildWorkDialog
          environmentId={localEnv}
          threadId={localThread}
          subagentId={subagentId}
          open
          trigger={null}
        />
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(getTargetedState).not.toHaveBeenCalled();

  // Start steering and hold the steer request open; base Stop must remain clickable and immediate.
  await userEvent.type(page.getByRole("textbox", { name: "Message subagent" }), "Check tests");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect.element(page.getByRole("button", { name: "Working…" })).toBeDisabled();

  const stopButton = page.getByRole("button", { name: "Stop subagent" });
  await expect.element(stopButton).toBeEnabled();
  await stopButton.click();

  // Dispatches legacy interruptTurn immediately with zero confirmation and zero exact Tasks calls.
  expect(state.confirmDialogSpy).not.toHaveBeenCalled();
  expect(page.getByRole("alertdialog").query()).toBeNull();
  expect(dispatched).toEqual([]);
  expect(
    state.commandCalls.filter((call) => call.command === threadEnvironment.interruptTurn),
  ).toEqual([
    {
      command: threadEnvironment.interruptTurn,
      input: { environmentId: localEnv, input: { threadId: localThread, subagentId } },
    },
  ]);
  expect(state.refreshNativeChildWork).toHaveBeenCalledTimes(1);

  finishSteer(AsyncResult.success(undefined));
  void screen;
});

it("routes Lineage oMLX workflow Stop through exact Tasks actions and hides Stop when runId is missing", async () => {
  setup();
  state.useRealAtomValue = true;
  const projection = makeThreadProjectionFixture();
  const workflowId = NodeId.make("omlx-wf");
  const missingRunChildId = NodeId.make("missing-run-child");
  const workflowChildThreadId = ThreadId.make("omlx-wf-thread");
  const missingRunThreadId = ThreadId.make("missing-run-thread");
  const now = projection.thread.updatedAt;
  const key = (n: number) => n.toString(16).padStart(64, "0");
  const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";

  state.projection = {
    ...projection,
    subagents: [
      {
        id: workflowId,
        threadId: projection.thread.id,
        runId: RunId.make("run-omlx"),
        parentNodeId: NodeId.make("parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("omlx"),
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: workflowChildThreadId,
        nativeTaskRef: {
          driver: ProviderDriverKind.make("omlx"),
          nativeId: "wf-1",
          strength: "strong",
        },
        prompt: "Run oMLX workflow",
        title: "oMLX workflow",
        workflow: {
          name: "oMLX workflow",
          phases: [{ index: 0, title: "Build", state: "running" }],
          agents: [],
          runHandles: null,
        },
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
      {
        id: missingRunChildId,
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: missingRunThreadId,
        nativeTaskRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "child-1",
          strength: "strong",
        },
        prompt: "Child without run",
        title: "Missing run child",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
  };

  const tasksState = buildTasksFixtureState({
    owner: { environmentId, threadId: projection.thread.id },
    mode: "targeted",
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: 2,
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
              kind: "native",
              work: "workflow",
              status: "running",
              subagent: { kind: "subagent", taskId: workflowId },
              control: {
                kind: "row",
                action: "stopWorkflow",
                locator: { kind: "subagent", taskId: workflowId },
                expectedGeneration: key(501),
              },
            },
          },
          {
            kind: "row",
            row: {
              key: key(2),
              kind: "native",
              work: "subagent",
              status: "running",
              subagent: { kind: "subagent", taskId: missingRunChildId },
              control: {
                kind: "row",
                action: "stopNativeChild",
                locator: { kind: "subagent", taskId: missingRunChildId },
                expectedGeneration: key(502),
              },
            },
          },
        ],
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 2, finalChunkIndex: 0 },
    ],
  });

  const remoteDelegateId = NodeId.make("remote-queued-delegate");
  const provenGenerations = new Map<NodeId, ThreadTaskGeneration>([
    [workflowId, key(501) as ThreadTaskGeneration],
    [missingRunChildId, key(502) as ThreadTaskGeneration],
    [remoteDelegateId, key(503) as ThreadTaskGeneration],
  ]);
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    subagents: [
      ...(state.projection as { subagents: unknown[] }).subagents,
      {
        id: remoteDelegateId,
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Remote queued task",
        title: "Remote worker",
        model: null,
        status: "pending",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        remoteChild: {
          environmentId: EnvironmentId.make("remote-env"),
          threadId: ThreadId.make("remote-thread"),
          label: "Studio",
        },
      },
    ],
  };

  const remoteDelegateRow: ThreadTasksRowV1 = {
    key: key(3),
    kind: "delegate",
    status: "queued",
    subagent: { kind: "subagent", taskId: remoteDelegateId },
    control: {
      kind: "row",
      action: "removeQueuedRemoteDelegate",
      locator: { kind: "subagent", taskId: remoteDelegateId },
      expectedGeneration: key(503),
    },
  };
  const tasksStateWithRemote = buildTasksFixtureState({
    owner: { environmentId, threadId: projection.thread.id },
    mode: "targeted",
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: 3,
      },
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "rows",
        index: 0,
        entries: [...tasksState.cut!.rows.values(), remoteDelegateRow].map((row) => ({
          kind: "row" as const,
          row,
        })),
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 3, finalChunkIndex: 0 },
    ],
  });

  const dispatched: Array<ThreadTaskSelectionV1> = [];
  const getTargetedState = vi.fn(() => tasksStateWithRemote);
  const override: ThreadTasksOverride = {
    getTargetedState,
    isActionAllowed: () => true,
    dispatchAction: async (input) => {
      dispatched.push(input.selection);
      return {
        _tag: "Success",
        value: {
          version: 1,
          receipt: {
            ...threadTaskStopReceiptFixtures.history.receipts[0],
            selectionKind: "row",
            totals: {
              accepted: 1,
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
  };

  // Without generation proof, remote delegate row has no Stop and zero targeted Tasks streams mount.
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadTasksOverrideProvider value={override}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats={false}
        />
      </ThreadTasksOverrideProvider>
    </ToastProvider>,
  );
  expect(getTargetedState).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /Remote worker/ }).query()).not.toBeNull();
  expect(
    screen.getByRole("button", { name: /Remove queued delegate Remote worker/ }).query(),
  ).toBeNull();

  await screen.rerender(
    <ToastProvider timeout={0}>
      <ThreadTasksOverrideProvider value={override}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={projection.thread.id}
          showLineage
          showSideChats={false}
          provenGenerations={provenGenerations}
        />
      </ThreadTasksOverrideProvider>
    </ToastProvider>,
  );

  // Both rows render in Lineage before asserting action availability.
  await expect.element(screen.getByText("oMLX workflow")).toBeVisible();
  await expect.element(screen.getByText("Missing run child")).toBeVisible();

  // Missing runId denies Stop on the provider-native child row.
  expect(
    screen.getByRole("button", { name: "Stop subagent Missing run child" }).query(),
  ).toBeNull();

  // Remote queued delegate shows its exact action label rather than generic "Stop subagent".
  await screen.getByText("Remote worker").hover();
  await screen.getByRole("button", { name: "Remove queued delegate Remote worker" }).click();

  // oMLX workflow Stop dispatches exact stopWorkflow with captured expectedGeneration.
  await screen.getByText("oMLX workflow").hover();
  await screen.getByRole("button", { name: "Stop workflow oMLX workflow" }).click();
  expect(dispatched).toEqual([
    {
      kind: "row",
      action: "removeQueuedRemoteDelegate",
      locator: { kind: "subagent", taskId: remoteDelegateId },
      expectedGeneration: key(503),
    },
    {
      kind: "row",
      action: "stopWorkflow",
      locator: { kind: "subagent", taskId: workflowId },
      expectedGeneration: key(501),
    },
  ]);
});

it.each([
  ["absent Tasks capabilities", {}],
  ["read-only Tasks capabilities", { threadTasksV1: true, threadTaskActionsV1: false }],
] as const)(
  "preserves legacy confirmation-free NativeChildWorkDialog Stop with %s (P1-2)",
  async (_label, capabilities) => {
    setup();
    const subagentId = NodeId.make("native-child-legacy");
    const localEnv = EnvironmentId.make("local-owner");
    const localThread = ThreadId.make("thread");

    const configAtom = serverEnvironment.configValueAtom(localEnv);
    const steerPermAtom = orchestrationEnvironment.steerNativeChild.permissionAtom(localEnv);
    state.atomResolver = (atom) => {
      if (atom === configAtom) {
        return { environment: { capabilities } };
      }
      if (atom === steerPermAtom) return true;
      return false;
    };
    state.commandSucceeds = true;
    state.nativeChildWork = {
      children: [
        {
          conversationId: "native-child-legacy",
          role: "Legacy child",
          prompt: "Check repo",
          canSteer: true,
          truncated: false,
          steps: [],
        },
      ],
    };

    const getTargetedState = vi.fn(() => buildTasksFixtureState(threadTasksFixtures.idle));
    await using screen = await render(
      <ThreadTasksOverrideProvider value={{ getTargetedState }}>
        <NativeChildWorkDialog
          environmentId={localEnv}
          threadId={localThread}
          subagentId={subagentId}
          open
          trigger={null}
        />
      </ThreadTasksOverrideProvider>,
    );

    expect(getTargetedState).not.toHaveBeenCalled();
    const stopButton = page.getByRole("button", { name: "Stop subagent" });
    await expect.element(stopButton).toBeVisible();
    await stopButton.click();

    expect(page.getByRole("alertdialog").query()).toBeNull();
    expect(state.commandCalls).toEqual([
      {
        command: threadEnvironment.interruptTurn,
        input: {
          environmentId: localEnv,
          input: { threadId: localThread, subagentId },
        },
      },
    ]);
    expect(state.refreshNativeChildWork).toHaveBeenCalledTimes(1);
    void screen;
  },
);

it.each([
  ["absent Tasks capabilities", {}],
  ["read-only Tasks capabilities", { threadTasksV1: true, threadTaskActionsV1: false }],
] as const)(
  "preserves legacy Lineage Stops for app-owned, eligible native, and Claude workflow children with %s and never falls back once exact actions are enabled (P1-2)",
  async (_label, capabilities) => {
    setup();
    const projection = makeThreadProjectionFixture();
    const now = projection.thread.updatedAt;
    const appChildId = NodeId.make("app-child");
    const appChildThreadId = ThreadId.make("app-child-thread");
    const nativeChildId = NodeId.make("native-child");
    const nativeChildThreadId = ThreadId.make("native-child-thread");
    const wfId = NodeId.make("claude-wf");
    const wfThreadId = ThreadId.make("claude-wf-thread");

    state.projection = {
      ...projection,
      subagents: [
        {
          id: appChildId,
          threadId: projection.thread.id,
          runId: RunId.make("run-app"),
          parentNodeId: NodeId.make("parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: projection.thread.providerInstanceId,
          providerThreadId: null,
          childThreadId: appChildThreadId,
          nativeTaskRef: null,
          prompt: "App work",
          title: "App worker",
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
        {
          id: nativeChildId,
          threadId: projection.thread.id,
          runId: RunId.make("run-native"),
          parentNodeId: NodeId.make("parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("omp"),
          providerInstanceId: projection.thread.providerInstanceId,
          providerThreadId: null,
          childThreadId: nativeChildThreadId,
          nativeTaskRef: {
            driver: ProviderDriverKind.make("omp"),
            nativeId: "omp-1",
            strength: "strong",
          },
          prompt: "Native work",
          title: "OMP worker",
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
        {
          id: wfId,
          threadId: projection.thread.id,
          runId: RunId.make("run-wf"),
          parentNodeId: NodeId.make("parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: projection.thread.providerInstanceId,
          providerThreadId: null,
          childThreadId: wfThreadId,
          nativeTaskRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: "wf-1",
            strength: "strong",
          },
          prompt: "Run workflow",
          title: "Claude workflow",
          workflow: {
            name: "Claude workflow",
            phases: [{ index: 0, title: "Plan", state: "running" }],
            agents: [],
            runHandles: null,
          },
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      ],
    };

    const configAtom = serverEnvironment.configValueAtom(environmentId);
    const stopWorkflowPermAtom =
      orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId);
    let currentCapabilities: Record<string, boolean> = { ...capabilities };
    state.atomResolver = (atom) => {
      if (atom === configAtom) {
        return { environment: { capabilities: currentCapabilities } };
      }
      if (atom === stopWorkflowPermAtom) return true;
      return false;
    };
    state.commandSucceeds = true;

    const idleTasks = buildTasksFixtureState(threadTasksFixtures.idle);
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadTasksOverrideProvider value={{ getTargetedState: () => idleTasks }}>
          <ThreadRelationshipsPanel
            environmentId={environmentId}
            threadId={projection.thread.id}
            showLineage
            showSideChats={false}
          />
        </ThreadTasksOverrideProvider>
      </ToastProvider>,
    );

    await screen.getByText("App worker").hover();
    await screen.getByRole("button", { name: "Stop subagent App worker" }).click();
    await screen.getByText("OMP worker").hover();
    await screen.getByRole("button", { name: "Stop subagent OMP worker" }).click();
    await screen.getByText("Claude workflow").hover();
    await screen.getByRole("button", { name: "Stop workflow Claude workflow" }).click();

    expect(state.commandCalls).toEqual([
      {
        command: threadEnvironment.interruptTurn,
        input: {
          environmentId,
          input: { threadId: projection.thread.id, subagentId: appChildId },
        },
      },
      {
        command: threadEnvironment.interruptTurn,
        input: {
          environmentId,
          input: { threadId: projection.thread.id, subagentId: nativeChildId },
        },
      },
      {
        command: orchestrationEnvironment.stopWorkflow,
        input: {
          environmentId,
          input: { threadId: projection.thread.id, subagentId: wfId },
        },
      },
    ]);

    // Once exact actions are advertised AND generations are proved, missing exact rows MUST stay unavailable (no legacy fallback).
    currentCapabilities = { threadTasksV1: true, threadTaskActionsV1: true };
    const provenGenerations = new Map<NodeId, ThreadTaskGeneration>([
      [appChildId, "a".repeat(64) as ThreadTaskGeneration],
      [nativeChildId, "b".repeat(64) as ThreadTaskGeneration],
      [wfId, "c".repeat(64) as ThreadTaskGeneration],
    ]);
    await screen.rerender(
      <ToastProvider timeout={0}>
        <ThreadTasksOverrideProvider
          value={{ getTargetedState: () => idleTasks, isActionAllowed: () => true }}
        >
          <ThreadRelationshipsPanel
            environmentId={environmentId}
            threadId={projection.thread.id}
            showLineage
            showSideChats={false}
            provenGenerations={provenGenerations}
          />
        </ThreadTasksOverrideProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole("button", { name: "Stop subagent App worker" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Stop subagent OMP worker" }).query()).toBeNull();
    expect(
      screen.getByRole("button", { name: "Stop workflow Claude workflow" }).query(),
    ).toBeNull();
  },
);

it("prioritizes displayed Lineage children ahead of unrendered provider-native roster entries within the 16-target cap (P2-3)", async () => {
  setup();
  state.useRealAtomValue = true;
  const projection = makeThreadProjectionFixture();
  const now = projection.thread.updatedAt;
  const unrenderedRoster = Array.from({ length: 18 }, (_, index) => ({
    id: NodeId.make(`roster-only-${index}`),
    threadId: projection.thread.id,
    runId: RunId.make(`run-${index}`),
    parentNodeId: NodeId.make("parent"),
    origin: "provider_native" as const,
    createdBy: "agent" as const,
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: `Roster entry ${index}`,
    title: `Roster entry ${index}`,
    model: null,
    status: "running" as const,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  }));
  const visibleChildId = NodeId.make("visible-child-19");
  const visibleChildThreadId = ThreadId.make("visible-child-thread-19");
  state.projection = {
    ...projection,
    subagents: [
      ...unrenderedRoster,
      {
        id: visibleChildId,
        threadId: projection.thread.id,
        runId: RunId.make("run-visible"),
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: visibleChildThreadId,
        nativeTaskRef: null,
        prompt: "Visible child",
        title: "Displayed child 19",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    ],
  };

  const provenGenerations = new Map<NodeId, ThreadTaskGeneration>([
    ...unrenderedRoster.map(
      (entry, index) =>
        [entry.id, (index + 1).toString(16).padStart(64, "0") as ThreadTaskGeneration] as const,
    ),
    [visibleChildId, (99).toString(16).padStart(64, "0") as ThreadTaskGeneration],
  ]);

  let requestedTargets: ReadonlyArray<unknown> = [];
  const idleTasks = buildTasksFixtureState(threadTasksFixtures.idle);
  await using screen = await render(
    <ThreadTasksOverrideProvider
      value={{
        supportsActions: true,
        isActionAllowed: () => true,
        getTargetedState: (_env, _thread, targets) => {
          requestedTargets = targets;
          return idleTasks;
        },
      }}
    >
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={projection.thread.id}
        showLineage
        showSideChats={false}
        provenGenerations={provenGenerations}
      />
    </ThreadTasksOverrideProvider>,
  );

  await expect.element(screen.getByText("Displayed child 19")).toBeVisible();
  expect(requestedTargets.length).toBeLessThanOrEqual(16);
  expect(requestedTargets).toContainEqual({ kind: "subagent", taskId: visibleChildId });
});

it("never offers exact Tasks Stop beside an independent getNativeChildWork transcript even when Tasks holds observation B (P1-3)", async () => {
  setup();
  const subagentId = NodeId.make("omp-native-child");
  const localEnv = EnvironmentId.make("local-owner");
  const localThread = ThreadId.make("thread");
  const genB = (103).toString(16).padStart(64, "0");
  const tasksStateB = buildTasksFixtureState(threadTasksFixtures.local);

  const steerPermAtom = orchestrationEnvironment.steerNativeChild.permissionAtom(localEnv);
  state.useRealAtomValue = true;
  state.atomResolver = (atom) => (atom === steerPermAtom ? true : undefined);
  state.nativeChildWork = {
    children: [
      {
        conversationId: "conv-a",
        role: "OMP subagent A",
        prompt: "Prompt from observation A",
        canSteer: false,
        truncated: false,
        steps: [],
      },
    ],
  };

  const dispatched: Array<ThreadTaskSelectionV1> = [];
  const getTargetedState = vi.fn(() => tasksStateB);
  const override: ThreadTasksOverride = {
    supportsActions: true,
    getTargetedState,
    isActionAllowed: () => true,
    dispatchAction: async (input) => {
      dispatched.push(input.selection);
      return {
        _tag: "Success",
        value: {
          version: 1,
          receipt: threadTaskStopReceiptFixtures.history.receipts[0],
        },
      };
    },
  };

  const DialogAny = NativeChildWorkDialog as unknown as (
    props: Record<string, unknown>,
  ) => React.JSX.Element;
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider value={override}>
        <DialogAny
          environmentId={localEnv}
          threadId={localThread}
          subagentId={subagentId}
          provenGeneration={genB}
          open
          trigger={null}
        />
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>,
  );

  await expect.element(page.getByText("Prompt from observation A")).toBeVisible();
  expect(getTargetedState).not.toHaveBeenCalled();
  expect(page.getByRole("button", { name: "Stop subagent" }).query()).toBeNull();
  expect(dispatched).toEqual([]);

  // Even after the delayed transcript refreshes in place to steerable observation B, only the base Stop is offered.
  state.commandSucceeds = true;
  state.nativeChildWork = {
    children: [
      {
        conversationId: "conv-b",
        role: "OMP subagent B",
        prompt: "Prompt from observation B",
        canSteer: true,
        truncated: false,
        steps: [],
      },
    ],
  };
  for (const listener of state.nativeChildWorkListeners) listener();
  await expect.element(page.getByText("Prompt from observation B")).toBeVisible();
  expect(getTargetedState).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Stop subagent" }).click();
  expect(dispatched).toEqual([]);
  expect(
    state.commandCalls.filter((call) => call.command === threadEnvironment.interruptTurn),
  ).toHaveLength(1);
});

const linkedEnvironmentId = EnvironmentId.make("linked-env");

function rosterLink(id: string, overrides: Partial<ThreadRosterLink> = {}): ThreadRosterLink {
  return {
    id: `local:${id}`,
    kind: "launched",
    target: { environmentId, threadId: ThreadId.make(id), isLocal: true },
    title: id,
    status: "completed",
    active: false,
    note: null,
    ...overrides,
  };
}

function setupRoster(roster: Partial<ThreadRoster>, access: ThreadRosterAccess = "editable") {
  setup();
  state.linkedEnvironments = new Map([[linkedEnvironmentId, "Build box"]]);
  state.rosterAccess = access;
  state.roster = {
    subagents: [],
    links: [],
    hiddenLinks: [],
    launchedFrom: null,
    note: null,
    activeSubagentCount: 0,
    activeLinkCount: 0,
    ...roster,
  };
}

const rosterPanel = (ref = scopeThreadRef(environmentId, threadId)) => (
  <ToastProvider timeout={0}>
    <ThreadRelationshipsPanel
      environmentId={ref.environmentId}
      threadId={ref.threadId}
      showLineage
      showSideChats={false}
    />
  </ToastProvider>
);
const renderRoster = () => render(rosterPanel(), { router: "/environment/fork" });

it("lists linked threads with status, environment and note, and opens them", async () => {
  setupRoster({
    links: [
      rosterLink("api-thread", { status: "running", active: true, note: "Owns the API" }),
      rosterLink("remote-thread", {
        id: "linked-env:remote-thread",
        status: null,
        target: {
          environmentId: linkedEnvironmentId,
          threadId: ThreadId.make("remote-thread"),
          isLocal: false,
        },
      }),
    ],
    launchedFrom: {
      title: "Planner",
      target: { environmentId, threadId: ThreadId.make("planner"), isLocal: true },
    },
  });
  await using screen = await renderRoster();
  await expect.element(screen.getByRole("heading", { name: "Lineage · 1 running" })).toBeVisible();
  const local = screen.getByRole("button", { name: /^api-thread/ });
  await expect.element(local.getByText("Owns the API")).toBeVisible();
  await expect.element(local.getByText("Running")).toBeVisible();
  const remote = screen.getByRole("button", { name: /^remote-thread/ });
  await expect.element(remote.getByText("on Build box")).toBeVisible();

  await remote.click();
  const linkedSurface = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(environmentId, threadId),
  ).surfaces[0];
  expect(linkedSurface).toMatchObject({
    viaEnvironmentId: environmentId,
    environmentId: linkedEnvironmentId,
    threadId: "remote-thread",
  });
  await local.click();
  expect(
    selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      scopeThreadRef(environmentId, threadId),
    ).surfaces,
  ).toHaveLength(2);
  await expect.element(screen.getByRole("button", { name: /^Planner/ })).toBeVisible();
});

it("hides, shows again and unlinks a linked thread", async () => {
  setupRoster({ links: [rosterLink("shown")], hiddenLinks: [rosterLink("tucked-away")] });
  await using screen = await renderRoster();
  // The actions take the pointer once the row is hovered.
  const openActions = async (title: string) => {
    await screen.getByRole("button", { name: new RegExp(`^${title}`) }).hover();
    await screen.getByRole("button", { name: `Link actions for ${title}` }).click();
  };
  await openActions("shown");
  await page.getByRole("menuitem", { name: "Hide" }).click();
  await openActions("shown");
  await page.getByRole("menuitem", { name: "Unlink" }).click();

  await expect.element(screen.getByText("tucked-away")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Hidden links/ }).click();
  await openActions("tucked-away");
  await page.getByRole("menuitem", { name: "Unhide" }).click();
  expect(state.rosterEdits.map(({ change }) => change)).toEqual([
    { type: "thread.link.hide", linkId: "local:shown" },
    { type: "thread.link.remove", linkId: "local:shown" },
    { type: "thread.link.unhide", linkId: "local:tucked-away" },
  ]);
});

const releaseShell = {
  environmentId: linkedEnvironmentId,
  id: ThreadId.make("peer"),
  projectId: "project",
  title: "Release checks",
  archivedAt: null,
  updatedAt: "2026-12-31T10:00:00.000Z",
  lineage: { relationshipToParent: null, parentThreadId: null },
};

it("links a picked thread from a linked environment with a note", async () => {
  setupRoster({});
  state.visibleShells = [releaseShell];
  await using screen = await renderRoster();
  await screen.getByRole("button", { name: "More thread actions" }).click();
  await page.getByRole("menuitem", { name: "Link thread…" }).click();
  const link = page.getByRole("button", { name: "Link", exact: true });
  await expect.element(link).toBeDisabled();
  await page.getByText("Release checks").click();
  await page.getByRole("textbox", { name: "Note (optional)" }).fill(" Runs the gates ");
  await link.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(state.rosterEdits).toEqual([
    {
      environmentId,
      threadId,
      change: {
        type: "thread.link.record",
        kind: "coordinated",
        targetThreadId: "peer",
        targetTitle: "Release checks",
        targetEnvironmentId: linkedEnvironmentId,
        note: "Runs the gates",
      },
    },
  ]);
});

it.each(["a search hides it", "it leaves the list"])(
  "does not link a picked thread once %s",
  async (cause) => {
    setupRoster({});
    state.visibleShells = [releaseShell];
    await using screen = await renderRoster();
    await screen.getByRole("button", { name: "More thread actions" }).click();
    await page.getByRole("menuitem", { name: "Link thread…" }).click();
    const link = page.getByRole("button", { name: "Link", exact: true });
    await page.getByText("Release checks").click();
    await expect.element(link).toBeEnabled();

    if (cause === "a search hides it") {
      await page.getByPlaceholder("Search threads or projects...").fill("nothing like it");
    } else {
      const target = {
        environmentId: linkedEnvironmentId,
        threadId: releaseShell.id,
        isLocal: false,
      };
      state.roster = { ...state.roster!, links: [rosterLink("Linked by the agent", { target })] };
      await screen.rerender(rosterPanel());
    }
    await expect.element(page.getByText("No active threads found.")).toBeVisible();
    await expect.element(link).toBeDisabled();
  },
);

const note = (text: string) => ({
  text,
  updatedAt: DateTime.makeUnsafe("2026-12-31T10:00:00Z"),
  updatedBy: "agent" as const,
});

const otherThreads = [
  { name: "another thread", next: scopeThreadRef(environmentId, ThreadId.make("other")) },
  {
    name: "the same thread id in another environment",
    next: scopeThreadRef(linkedEnvironmentId, threadId),
  },
];

it.each(
  otherThreads.flatMap((row) => [
    { ...row, item: "Edit note…" },
    { ...row, item: "Link thread…" },
  ]),
)("closes the $item dialog for good on a move to $name", async ({ next, item }) => {
  setupRoster({ note: note("Ship on Friday") });
  await using screen = await renderRoster();
  await screen.getByRole("button", { name: "More thread actions" }).click();
  await page.getByRole("menuitem", { name: item }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await screen.rerender(rosterPanel(next));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(rosterPanel());
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("keeps the next thread's note open when the last thread's save finishes", async () => {
  setupRoster({ note: note("Ship on Friday") });
  const save = Promise.withResolvers<boolean>();
  state.saveRosterEdit = () => save.promise;
  await using screen = await renderRoster();
  await screen.getByRole("button", { name: /^Thread note/ }).click();
  const editor = page.getByRole("textbox", { name: "Thread note" });
  await editor.fill("Ship on Monday");
  await page.getByRole("button", { name: "Save" }).click();

  await screen.rerender(rosterPanel(otherThreads[0]!.next));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /^Thread note/ }).click();
  await editor.fill("The other thread's draft");
  save.resolve(true);
  await save.promise;
  await screen.rerender(rosterPanel(otherThreads[0]!.next));
  await expect.element(editor).toHaveValue("The other thread's draft");
  expect(state.rosterEdits).toEqual([
    { environmentId, threadId, change: { type: "thread.note.set", text: "Ship on Monday" } },
  ]);
});

it("locks the note while it is being saved", async () => {
  setupRoster({ note: note("Ship on Friday") });
  const save = Promise.withResolvers<boolean>();
  state.saveRosterEdit = () => save.promise;
  await using screen = await renderRoster();
  await screen.getByRole("button", { name: /^Thread note/ }).click();
  const editor = page.getByRole("textbox", { name: "Thread note" });
  await editor.fill("Ship on Monday");
  state.roster = { ...state.roster!, note: note("Ship tomorrow") };
  await screen.rerender(rosterPanel());
  const loadLatest = page.getByRole("button", { name: "Load latest" });
  await expect.element(loadLatest).toBeEnabled();
  await page.getByRole("button", { name: "Save" }).click();
  await expect.element(editor).toHaveAttribute("readonly");
  await expect.element(loadLatest).toBeDisabled();

  save.resolve(false);
  await expect.element(editor).not.toHaveAttribute("readonly");
  await expect.element(loadLatest).toBeEnabled();
  await expect.element(editor).toHaveValue("Ship on Monday");
});

it("edits a note, says when it changed meanwhile, and clears it", async () => {
  setupRoster({ note: note("Ship on Friday") });
  await using screen = await renderRoster();
  await screen.getByRole("button", { name: "Thread note: Ship on Friday" }).click();
  const editor = page.getByRole("textbox", { name: "Thread note" });
  await editor.fill("Ship on Monday");
  state.roster = { ...state.roster!, note: note("Ship tomorrow") };
  await screen.rerender(rosterPanel());
  await page.getByRole("button", { name: "Load latest" }).click();
  await expect.element(editor).toHaveValue("Ship tomorrow");
  await editor.fill("Ship on Tuesday");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: /^Thread note/ }).click();
  await page.getByRole("button", { name: "Clear note" }).click();
  await vi.waitFor(() =>
    expect(state.rosterEdits.map(({ change }) => change)).toEqual([
      { type: "thread.note.set", text: "Ship on Tuesday" },
      { type: "thread.note.set", text: null },
    ]),
  );
});

it.each(["read-only", "unsupported"] as const)(
  "shows links and the note without ways to change them when %s",
  async (access) => {
    setupRoster(
      {
        links: [rosterLink("shown")],
        hiddenLinks: [rosterLink("tucked-away")],
        note: {
          text: "Ship on Friday",
          updatedAt: DateTime.makeUnsafe("2026-12-31T10:00:00Z"),
          updatedBy: "user",
        },
      },
      access,
    );
    await using screen = await renderRoster();
    await screen.getByRole("button", { name: /Hidden links/ }).click();
    await expect.element(screen.getByRole("button", { name: /^tucked-away/ })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Link actions/ }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: /^Thread note/ }).click();
    await expect
      .element(page.getByRole("textbox", { name: "Thread note" }))
      .toHaveAttribute("readonly");
    await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
  },
);

const remoteTask = (id: string, status: string, second: number, runId: string | null = null) => ({
  id: NodeId.make(id),
  threadId,
  runId,
  childThreadId: null,
  remoteChild: {
    environmentId: linkedEnvironmentId,
    threadId: ThreadId.make("remote-thread"),
    label: "Build box",
  },
  title: id,
  prompt: id,
  status,
  origin: "app_owned",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: "codex",
  startedAt: DateTime.makeUnsafe(`2026-12-31T10:00:0${second}Z`),
  completedAt: status === "completed" ? DateTime.makeUnsafe("2026-12-31T10:01:00Z") : null,
  updatedAt: DateTime.makeUnsafe(`2026-12-31T10:00:0${second}Z`),
  result: null,
});

it("shows follow-ups to one linked-environment thread as one running agent", async () => {
  setup();
  state.projection = {
    ...makeThreadProjectionFixture(),
    subagents: [remoteTask("First ask", "running", 1), remoteTask("Queued ask", "pending", 2)],
  };
  await using screen = await renderRoster();
  await expect.element(screen.getByRole("heading", { name: "Lineage · 1 running" })).toBeVisible();
  await expect.element(screen.getByText("First ask")).toBeVisible();
  await expect.element(screen.getByText("Queued ask")).not.toBeInTheDocument();
});

it("shows a finished remote task running again while its connected thread runs", async () => {
  setup();
  state.projection = {
    ...makeThreadProjectionFixture(),
    subagents: [remoteTask("Remote ask", "completed", 1)],
  };
  state.rosterShells = new Map([
    [
      "remote-thread",
      { title: "Remote", source: { status: "running", activityRunStatus: "running" } },
    ],
  ]);
  await using screen = await renderRoster();
  await expect.element(screen.getByRole("heading", { name: "Lineage · 1 running" })).toBeVisible();
  await expect.element(screen.getByText("Remote ask")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Previous agents/ }))
    .not.toBeInTheDocument();
});

it("leaves out remote tasks of rolled-back turns and of hidden threads", async () => {
  setup();
  const hidden = remoteTask("Hidden ask", "running", 2);
  state.projection = {
    ...makeThreadProjectionFixture(),
    runs: [{ id: "undone", ordinal: 1, status: "rolled_back" }],
    subagents: [
      remoteTask("Undone ask", "running", 1, "undone"),
      { ...remoteTask("Undone inline ask", "running", 1, "undone"), remoteChild: undefined },
      {
        ...hidden,
        remoteChild: { ...hidden.remoteChild, threadId: ThreadId.make("hidden-thread") },
      },
      {
        ...remoteTask("Kept ask", "running", 3),
        remoteChild: { ...hidden.remoteChild, threadId: ThreadId.make("unloaded-thread") },
      },
    ],
  };
  state.hiddenKeys = new Set([
    threadKey(scopeThreadRef(linkedEnvironmentId, ThreadId.make("hidden-thread"))),
  ]);
  await using screen = await renderRoster();
  // A thread this client has not loaded follows the thread it is listed in.
  await expect.element(screen.getByText("Kept ask")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Lineage · 1 running" })).toBeVisible();
  await expect.element(screen.getByText("Undone ask")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Hidden ask")).not.toBeInTheDocument();
});
