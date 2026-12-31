import "~/index.css";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  BearerConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  createThreadTasksEnvironmentAtoms,
  reduceThreadTasks,
  reduceThreadTasksFixture,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTaskStopReceiptFixtures,
  threadTasksFixtureKeys,
  threadTasksFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ScheduledTaskId,
  ThreadId,
  ThreadTasksError,
  WS_METHODS,
  type ApplyThreadTaskActionInputV1,
  type AuthSessionState,
  type ContextPolicyCapability,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
  type ThreadContextPolicy,
  type ThreadToolsSnapshot,
  type ServerConfig,
  type ThreadTaskSelectionV1,
  ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Profiler, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  selectAgentPanel,
  type AgentPanel as AgentPanelData,
} from "@t3tools/client-runtime/state/threads";
import type { SaveThreadContextPolicyResult } from "./agentPanel.logic";

const mockState = vi.hoisted(() => ({
  panel: null as AgentPanelData | null,
  directToolsAtom: null as Atom.Writable<ThreadToolsReadState> | null,
  linkedToolsAtom: null as Atom.Writable<ThreadToolsReadState> | null,
  expandedReads: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>,
  refreshCalls: 0,
  onRefresh: (() => {}) as () => void,
  canEditContextPolicy: false,
  contextPolicyEnabledChecks: [] as Array<boolean>,
  savedPolicies: [] as Array<{
    readonly contextPolicy: ThreadContextPolicy | null;
    readonly commandId: CommandId;
  }>,
  onSavePolicy: (async () => ({ ok: true as const })) as (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveThreadContextPolicyResult>,
}));

const testState = vi.hoisted(() => ({
  canEditSchedules: true,
  selectThreadTasksCalls: 0,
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

vi.mock(import("@t3tools/client-runtime/state/thread-tasks"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    selectThreadTasks: ((state: ThreadTasksState) => {
      testState.selectThreadTasksCalls += 1;
      return actual.selectThreadTasks(state);
    }) as typeof actual.selectThreadTasks,
  };
});

vi.mock(import("./agentPanel.logic"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useWebAgentPanel: () => mockState.panel,
    useLinkedAgentPanel: () => mockState.panel,
    useWebAgentPanelThreadCosts: () => ({ kind: "unknown" as const }),
    useWebContextPolicyActions: (_threadRef: ScopedThreadRef, enabled: boolean) => {
      mockState.contextPolicyEnabledChecks.push(enabled);
      return {
        canEdit: enabled && mockState.canEditContextPolicy,
        savePolicy: async (contextPolicy: ThreadContextPolicy | null, commandId: CommandId) => {
          mockState.savedPolicies.push({ contextPolicy, commandId });
          return mockState.onSavePolicy(contextPolicy, commandId);
        },
      };
    },
    useWebAgentTools: (threadRef: ScopedThreadRef, expanded: boolean) => {
      const atom = mockState.directToolsAtom ?? EMPTY_TOOLS_ATOM;
      const state = useAtomValue(atom);
      if (expanded) {
        mockState.expandedReads.push({
          environmentId: threadRef.environmentId,
          threadId: threadRef.threadId,
        });
      }
      return {
        state: expanded ? state : { status: "collapsed" as const },
        refresh: () => {
          mockState.refreshCalls += 1;
          mockState.onRefresh();
        },
      };
    },
    useLinkedAgentTools: (_target: LinkedThreadTarget, expanded: boolean) => {
      const atom = mockState.linkedToolsAtom ?? EMPTY_TOOLS_ATOM;
      const state = useAtomValue(atom);
      return expanded ? state : { status: "collapsed" as const };
    },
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
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  clearPendingThreadTaskActionsForTests,
  ThreadTasksOverrideProvider,
  type ThreadTasksOverride,
} from "../../state/threadTasks";
import { AgentPanel, LinkedAgentPanel } from "./AgentPanel";
import { openAgentTasks } from "./agentPanel.logic";
import { ChatHeader } from "./ChatHeader";

const EMPTY_TOOLS_ATOM = Atom.make<ThreadToolsReadState>({ status: "collapsed" });

const environmentId = EnvironmentId.make("local-owner");
const threadId = ThreadId.make("thread");
const threadRef = scopeThreadRef(environmentId, threadId);

const buildStateFromFixture = (fixture: Parameters<typeof reduceThreadTasksFixture>[0]) =>
  reduceThreadTasksFixture(fixture, "fixture-conn", `override:${fixture.owner.environmentId}`);

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  clearPendingThreadTaskActionsForTests();
  mockState.panel = null;
  mockState.directToolsAtom = null;
  mockState.linkedToolsAtom = null;
  mockState.canEditContextPolicy = false;
  testState.canEditSchedules = true;
  testState.selectThreadTasksCalls = 0;
}

function makeInMemoryTasksBackend(input: {
  readonly environmentId: EnvironmentId;
  readonly initialCapabilities: {
    readonly threadTasksV1?: boolean;
    readonly peerThreadTasksRelayV1?: boolean;
    readonly threadTaskActionsV1?: boolean;
  };
  readonly initialSession: AuthSessionState;
  readonly initialFrames: ReadonlyArray<ThreadTasksFrameV1>;
}) {
  const registry = AtomRegistry.make();
  let currentSession = input.initialSession;
  let currentFrames = input.initialFrames;
  let activeQueue: Queue.Queue<ThreadTasksFrameV1> | null = null;
  const rpcActionCalls: Array<ApplyThreadTaskActionInputV1> = [];
  const directSubscribe = vi.fn();
  const linkedSubscribe = vi.fn();
  const sessionRequests = vi.fn();
  const configSubscriptions = vi.fn(() => Stream.never);
  const pageRequests = vi.fn(() => Effect.die("Unexpected receipt request"));
  const frames = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<ThreadTasksFrameV1>();
        activeQueue = queue;
        for (const frame of currentFrames) {
          yield* Queue.offer(queue, frame);
        }
        return Stream.fromQueue(queue);
      }),
    );
  const openDirect = () => {
    directSubscribe();
    return frames();
  };
  const openLinked = () => {
    linkedSubscribe();
    return frames();
  };

  const makeSocket = (capabilities: typeof input.initialCapabilities): RpcSession =>
    ({
      initialConfig: Effect.succeed({
        environment: { capabilities },
      } as unknown as ServerConfig),
      subscribeServerConfig: configSubscriptions,
      client: {
        [ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]: pageRequests,
        [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: openDirect,
        [WS_METHODS.peerLinksSubscribeThreadTasks]: openLinked,
        [ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]: (
          payload: ApplyThreadTaskActionInputV1,
        ) => {
          rpcActionCalls.push(payload);
          return Effect.succeed({
            version: 1 as const,
            receipt: {
              operationId: payload.requestId,
              revision: 1,
              requestedAt: DateTime.makeUnsafe("2026-01-01T10:05:00Z"),
              selectionKind: payload.selection.kind,
              settled: true,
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
          });
        },
      },
    }) as unknown as RpcSession;

  const makePrepared = (connectionId: string): PreparedConnection => ({
    environmentId: input.environmentId,
    label: "In-memory test host",
    httpBaseUrl: `https://${connectionId}.example.test`,
    socketUrl: `wss://${connectionId}.example.test/ws`,
    httpAuthorization: null,
    target: new BearerConnectionTarget({
      environmentId: input.environmentId,
      label: "In-memory test host",
      connectionId,
    }),
  });

  const initialSocket = makeSocket(input.initialCapabilities);
  const initialPrepared = makePrepared("conn-1");
  let sessionRef: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>> | null = null;
  let preparedRef: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>> | null = null;

  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      sessionRequests();
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(currentSession), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );

  const registryLayer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      sessionRef = yield* SubscriptionRef.make(Option.some(initialSocket));
      preparedRef = yield* SubscriptionRef.make(Option.some(initialPrepared));
      const supervisor = {
        target: initialPrepared.target,
        session: sessionRef,
        prepared: preparedRef,
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
      return {
        followStream: (
          _id: EnvironmentId,
          stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: (
          _id: EnvironmentId,
          stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        run: <A, E>(
          _id: EnvironmentId,
          effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
    }),
  );

  const runtime = Atom.runtime(
    Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, httpClient), registryLayer),
  );

  const transport = createThreadTasksEnvironmentAtoms(runtime);
  const sessionAtoms = createEnvironmentSessionAtoms(runtime);
  const actionCommand = transport.applyAction;

  const pushFramesFn = runtime.fn((frames: ReadonlyArray<ThreadTasksFrameV1>) =>
    Effect.gen(function* () {
      if (activeQueue === null) return;
      for (const frame of frames) {
        yield* Queue.offer(activeQueue, frame);
      }
    }),
  );

  const reconnectFn = runtime.fn(
    (next: {
      readonly connectionId: string;
      readonly session: AuthSessionState;
      readonly capabilities: {
        readonly threadTasksV1?: boolean;
        readonly threadTaskActionsV1?: boolean;
      };
      readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
    }) =>
      Effect.gen(function* () {
        currentSession = next.session;
        currentFrames = next.frames;
        const nextPrepared = makePrepared(next.connectionId);
        const nextSocket = makeSocket(next.capabilities);
        if (preparedRef !== null) {
          yield* SubscriptionRef.set(preparedRef, Option.some(nextPrepared));
        }
        if (sessionRef !== null) {
          yield* SubscriptionRef.set(sessionRef, Option.some(nextSocket));
        }
      }),
  );

  return {
    registry,
    transport,
    actionCommand,
    rpcActionCalls,
    directSubscribe,
    linkedSubscribe,
    sessionAtoms,
    sessionRequests,
    configSubscriptions,
    pageRequests,
    pushFrames(frames: ReadonlyArray<ThreadTasksFrameV1>) {
      registry.set(pushFramesFn, frames);
    },
    reconnect(next: {
      readonly connectionId: string;
      readonly session: AuthSessionState;
      readonly capabilities: {
        readonly threadTasksV1?: boolean;
        readonly threadTaskActionsV1?: boolean;
      };
      readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
    }) {
      registry.set(reconnectFn, next);
    },
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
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
            originTitle={null}
            originDescription={null}
            onOpenOrigin={() => undefined}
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
    <AppAtomRegistryProvider>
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
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>,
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

it("keeps the mounted Tasks leaf cached with zero new derivations during transcript text delta updates and updates on semantic Tasks frames", async () => {
  setup();
  using backend = makeInMemoryTasksBackend({
    environmentId,
    initialCapabilities: { threadTasksV1: true, threadTaskActionsV1: true },
    initialSession: {
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3",
      },
      sessionMethod: "bearer-access-token",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    },
    initialFrames: threadTasksFixtures.local.frames,
  });
  const override: ThreadTasksOverride = {
    transport: backend.transport,
    actionCommand: backend.actionCommand,
  };
  let parentRenders = 0;
  let panelRenders = 0;
  const noopCompact = () => undefined;

  function StreamingParent() {
    const [streamedText, setStreamedText] = useState("chunk-0");
    const [compactDisabled, setCompactDisabled] = useState(true);
    return (
      <RegistryContext.Provider value={backend.registry}>
        <ThreadTasksOverrideProvider value={override}>
          <button
            type="button"
            onClick={() => {
              setStreamedText((value) => `${value}+delta`);
              setCompactDisabled((value) => !value);
            }}
          >
            Emit delta
          </button>
          <p data-testid="stream">{streamedText}</p>
          <Profiler
            id="agent-panel"
            onRender={() => {
              panelRenders += 1;
            }}
          >
            <AgentPanel
              threadRef={threadRef}
              config={null}
              projectPath={null}
              environmentLabel="Local"
              compactDisabled={compactDisabled}
              compactTarget={null}
              onCompact={noopCompact}
            />
          </Profiler>
        </ThreadTasksOverrideProvider>
      </RegistryContext.Provider>
    );
  }

  await using screen = await render(
    <Profiler
      id="streaming-parent"
      onRender={() => {
        parentRenders += 1;
      }}
    >
      <StreamingParent />
    </Profiler>,
  );
  await expect.element(screen.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop all", exact: true })).toBeVisible();

  const rowNodeBefore = screen.container.querySelector<HTMLElement>(
    `[data-task-row-key="${threadTasksFixtureKeys.held}"]`,
  );
  expect(rowNodeBefore).not.toBeNull();

  const parentRendersBefore = parentRenders;
  const panelRendersBefore = panelRenders;
  const derivationsBefore = testState.selectThreadTasksCalls;
  expect(derivationsBefore).toBeGreaterThan(0);

  const emitButton = screen.getByRole("button", { name: "Emit delta", exact: true });
  await emitButton.click();
  await emitButton.click();
  await emitButton.click();
  await expect.element(screen.getByTestId("stream")).toHaveTextContent("chunk-0+delta+delta+delta");

  // Parent and AgentPanel re-rendered for each delta, while the memoized Tasks leaf had zero new derivations and kept row DOM identity.
  expect(parentRenders).toBeGreaterThanOrEqual(parentRendersBefore + 3);
  expect(panelRenders).toBeGreaterThanOrEqual(panelRendersBefore + 3);
  expect(testState.selectThreadTasksCalls).toBe(derivationsBefore);
  expect(
    screen.container.querySelector(`[data-task-row-key="${threadTasksFixtureKeys.held}"]`),
  ).toBe(rowNodeBefore);

  // A semantic Tasks update frame DOES trigger derivation and updates the rendered row.
  const epoch = threadTasksFixtures.local.frames[0]!.epoch;
  const localCut = buildStateFromFixture(threadTasksFixtures.local).cut!;
  const heldRow = localCut.rows.get(threadTasksFixtureKeys.held)!;
  backend.pushFrames([
    {
      version: 1,
      epoch,
      revision: 2,
      kind: "patch",
      baseRevision: 1,
      index: 0,
      upserts: [
        {
          kind: "row",
          row: { ...heldRow, title: "Updated queued prompt" },
        },
      ],
      removes: [],
    },
    {
      version: 1,
      epoch,
      revision: 2,
      kind: "ready",
      totalCount: localCut.rows.size,
      finalChunkIndex: 0,
    },
  ]);

  await expect.element(screen.getByText("Updated queued prompt")).toBeVisible();
  expect(testState.selectThreadTasksCalls).toBeGreaterThan(derivationsBefore);
});

it("drives real command permissions and live availability transitions through an in-memory Tasks subscription (P2-5)", async () => {
  setup();
  const makeTeamHostSession = (profile: "trusted-operator" | "viewer"): AuthSessionState => ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3",
    },
    sessionMethod: "bearer-access-token",
    scopes: [...TEAM_HOST_PERMISSIONS[profile]],
    permissions: [...TEAM_HOST_PERMISSIONS[profile]],
    teamHost: {
      enrollmentId: TeamHostEnrollmentId.make("enroll-1"),
      profile,
    },
  });

  using backend = makeInMemoryTasksBackend({
    environmentId,
    initialCapabilities: { threadTasksV1: true, threadTaskActionsV1: true },
    initialSession: makeTeamHostSession("trusted-operator"),
    initialFrames: threadTasksFixtures.teamHost.frames,
  });

  await using screen = await render(
    <RegistryContext.Provider value={backend.registry}>
      <ThreadTasksOverrideProvider
        value={{ transport: backend.transport, actionCommand: backend.actionCommand }}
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
    </RegistryContext.Provider>,
  );

  // Trusted operator on Team Host gets Stop all via real createThreadTaskActionCommand.permissionAtom.
  const stopAllButton = screen.getByRole("button", { name: "Stop all", exact: true });
  await expect.element(stopAllButton).toBeVisible();
  await expect.element(screen.getByText("Schedules are hidden on this connection.")).toBeVisible();

  await stopAllButton.click();
  await vi.waitFor(() => expect(backend.rpcActionCalls).toHaveLength(1));
  expect(backend.rpcActionCalls[0]).toMatchObject({
    threadId,
    selection: { kind: "all" },
  });

  // Downgrading the live session to Team Host viewer removes Stop all and action controls automatically.
  backend.reconnect({
    connectionId: "conn-viewer",
    session: makeTeamHostSession("viewer"),
    capabilities: { threadTasksV1: true, threadTaskActionsV1: true },
    frames: threadTasksFixtures.teamHostViewer.frames,
  });
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "Stop all" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Stop native child" }).query()).toBeNull();
  });

  // Dropping read capability switches live Tasks to unavailable and clears previous rows.
  backend.reconnect({
    connectionId: "conn-unsupported",
    session: makeTeamHostSession("viewer"),
    capabilities: { threadTasksV1: false, threadTaskActionsV1: false },
    frames: [],
  });
  await expect
    .element(screen.getByRole("heading", { name: "Tasks", exact: true }))
    .not.toBeInTheDocument();
  expect(screen.container.querySelectorAll("[data-task-row-key]")).toHaveLength(0);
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
  let resolveLateRowStop!: (
    value:
      | {
          readonly _tag: "Success";
          readonly value: {
            readonly version: 1;
            readonly receipt: ThreadTaskStopSummaryV1;
          };
        }
      | { readonly _tag: "Failure"; readonly error: unknown },
  ) => void;
  let historyCall = 0;

  const fetchStopPage: NonNullable<ThreadTasksOverride["fetchStopPage"]> = async ({ request }) => {
    if (request.page.kind === "targets") {
      return {
        _tag: "Success",
        value: {
          ...threadTaskStopReceiptFixtures.targets,
          operationId: request.page.operationId,
        },
      };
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
    actionAllowed = access.actionsSupported,
  ) => (
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider
        value={{
          getDirectState: () =>
            tasksState.cut === null || access.accessKey === null
              ? tasksState
              : { ...tasksState, cut: { ...tasksState.cut, accessKey: access.accessKey } },
          getReadAccess: () => access,
          isActionAllowed: () => actionAllowed,
          dispatchAction: async ({ selection }) => {
            if (selection.kind === "row") {
              return new Promise((resolve) => {
                resolveLateRowStop = resolve;
              });
            }
            return {
              _tag: "Success",
              value: {
                version: 1,
                receipt: threadTaskStopReceiptFixtures.history.receipts[0],
              },
            };
          },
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
    </AppAtomRegistryProvider>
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

  // Start loading page 2 and a row Stop and leave both in flight across revocation.
  await screen.getByRole("button", { name: "Load earlier stops", exact: true }).click();
  expect(historyCall).toBe(2);
  await screen.getByRole("button", { name: "Remove", exact: true }).click();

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

  // Resolve the late in-flight row Stop and history page from the old operator identity after revocation.
  const lateRowReceipt: ThreadTaskStopSummaryV1 = {
    ...threadTaskStopReceiptFixtures.history.receipts[0],
    operationId: "33333333-3333-4333-8333-333333333333",
    selectionKind: "row",
    totals: {
      accepted: 0,
      outstanding: 0,
      confirmed: 9,
      ended: 0,
      refused: 0,
      unsupported: 0,
      failed: 0,
    },
  };
  resolveLateRowStop({
    _tag: "Success",
    value: {
      version: 1,
      receipt: lateRowReceipt,
    },
  });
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
    renderPanel(
      idleState,
      {
        readable: true,
        accessKey: "viewer-session-2",
        actionsSupported: true,
      },
      false,
    ),
  );
  await screen.getByRole("button", { name: "Recent stops", exact: true }).click();
  await expect.element(screen.getByText("No recent stops recorded.")).toBeVisible();
  expect(screen.getByText(/7 confirmed/).query()).toBeNull();
  expect(screen.getByText(/5 confirmed/).query()).toBeNull();
  expect(screen.getByText(/9 confirmed/).query()).toBeNull();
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

it.each([
  { mode: "direct", advertised: false, subscriptions: 0 },
  { mode: "direct", advertised: true, subscriptions: 1 },
  { mode: "linked", advertised: false, subscriptions: 0 },
  { mode: "linked", advertised: true, subscriptions: 1 },
] as const)(
  "opens a $mode Agent panel with $subscriptions Tasks subscriptions when advertised=$advertised",
  async ({ mode, advertised, subscriptions }) => {
    setupToolsAndContext();
    const fixture = mode === "direct" ? threadTasksFixtures.local : threadTasksFixtures.linked;
    const viaEnvironmentId = environmentId;
    using backend = makeInMemoryTasksBackend({
      environmentId: mode === "direct" ? fixture.owner.environmentId : viaEnvironmentId,
      initialCapabilities: {
        threadTasksV1: mode === "direct" && advertised,
        peerThreadTasksRelayV1: mode === "linked" && advertised,
      },
      initialSession: {
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: [],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3",
        },
        sessionMethod: "bearer-access-token",
        permissions: [AuthOrchestrationReadScope],
        scopes: [AuthOrchestrationReadScope],
      },
      initialFrames: fixture.frames,
    });
    const transportEnv = mode === "direct" ? fixture.owner.environmentId : viaEnvironmentId;
    const sessionState = backend.sessionAtoms.socketSessionStateAtom(transportEnv);
    using _observeSession = { [Symbol.dispose]: backend.registry.mount(sessionState) };
    await vi.waitFor(() => expect(backend.registry.get(sessionState)._tag).toBe("Success"));
    const sessionRequestsBeforeOpen = backend.sessionRequests.mock.calls.length;
    using consoleError = vi.spyOn(console, "error");
    await using screen = await render(
      <RegistryContext.Provider value={backend.registry}>
        <ThreadTasksOverrideProvider
          value={{
            transport: backend.transport,
            initialConfigValueAtom: backend.sessionAtoms.initialConfigValueAtom,
          }}
        >
          {mode === "direct" ? (
            <AgentPanel
              threadRef={fixture.owner}
              config={null}
              projectPath={null}
              environmentLabel="Local"
              compactDisabled
              compactTarget={null}
              onCompact={() => undefined}
            />
          ) : (
            <LinkedAgentPanel
              target={{ ...fixture.owner, viaEnvironmentId, label: "Studio", title: null }}
              visible
            />
          )}
        </ThreadTasksOverrideProvider>
      </RegistryContext.Provider>,
    );
    await vi.waitFor(() =>
      expect(
        backend.registry.get(backend.sessionAtoms.initialConfigValueAtom(transportEnv)),
      ).not.toBeNull(),
    );
    const tasks = screen.getByRole("heading", { name: "Tasks", exact: true });
    if (advertised) {
      await expect.element(tasks).toBeVisible();
      await vi.waitFor(() =>
        expect(
          mode === "direct" ? backend.directSubscribe : backend.linkedSubscribe,
        ).toHaveBeenCalledTimes(subscriptions),
      );
    } else {
      await expect.element(tasks).not.toBeInTheDocument();
    }
    expect(backend.directSubscribe).toHaveBeenCalledTimes(mode === "direct" ? subscriptions : 0);
    expect(backend.linkedSubscribe).toHaveBeenCalledTimes(mode === "linked" ? subscriptions : 0);
    expect(backend.rpcActionCalls).toHaveLength(0);
    expect(mockState.expandedReads).toHaveLength(0);
    expect(backend.sessionRequests).toHaveBeenCalledTimes(sessionRequestsBeforeOpen);
    expect(backend.configSubscriptions).not.toHaveBeenCalled();
    expect(backend.pageRequests).not.toHaveBeenCalled();
    expect(mockState.savedPolicies).toHaveLength(0);
    await expect
      .element(screen.getByRole("button", { name: "Tools", exact: true }))
      .toHaveAttribute("aria-expanded", "false");
    expect(consoleError).not.toHaveBeenCalled();
  },
);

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

it("surfaces owner unavailability reasons on completed zero-row cuts and gates Recent stops on a readable receipt path (P3-1)", async () => {
  setup();
  const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
  const linkedTarget = {
    viaEnvironmentId: EnvironmentId.make("local-owner"),
    environmentId: EnvironmentId.make("linked-owner"),
    threadId,
    label: "Studio",
    title: "Linked thread",
  };
  const expiredLinkedState = buildStateFromFixture({
    owner: { environmentId: linkedTarget.environmentId, threadId },
    mode: "linked",
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "expired",
        totalCount: 0,
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 0, finalChunkIndex: null },
    ],
  });
  const provenanceMismatchDirect = buildStateFromFixture({
    owner: { environmentId, threadId },
    mode: "direct",
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "provenance_mismatch",
        totalCount: 0,
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 0, finalChunkIndex: null },
    ],
  });
  const loadingState: ThreadTasksState = {
    owner: { environmentId, threadId },
    mode: "direct",
    connectionId: "loading-1",
    cut: null,
    sync: { kind: "loading" },
  };
  const completeIdleState = buildStateFromFixture(threadTasksFixtures.idle);
  const sourcePartialEmptyState = buildStateFromFixture({
    owner: { environmentId, threadId },
    mode: "direct",
    frames: [
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: 0,
      },
      {
        version: 1,
        epoch,
        revision: 1,
        kind: "rows",
        index: 0,
        entries: [
          {
            kind: "source",
            source: {
              key: (99).toString(16).padStart(64, "0"),
              kind: "peer",
              availability: "offline",
              label: "Studio",
            },
          },
        ],
      },
      { version: 1, epoch, revision: 1, kind: "ready", totalCount: 0, finalChunkIndex: 0 },
    ],
  });

  // Expired linked cut shows its specific reason (not generic incomplete-empty) and hides Recent stops.
  await using screen = await render(
    <ThreadTasksOverrideProvider value={{ getLinkedState: () => expiredLinkedState }}>
      <LinkedAgentPanel target={linkedTarget} onConnect={() => undefined} visible />
    </ThreadTasksOverrideProvider>,
  );
  await expect
    .element(screen.getByText("Link expired. Re-link the environment to inspect live Tasks."))
    .toBeVisible();
  expect(screen.getByText("Active work could not be fully verified.").query()).toBeNull();
  expect(screen.getByRole("button", { name: /Recent stops/ }).query()).toBeNull();

  // Direct provenance_mismatch completed owner cut surfaces its specific reason and hides Recent stops.
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => provenanceMismatchDirect,
        getReadAccess: () => ({ readable: true, accessKey: "op-1", actionsSupported: true }),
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
    </ThreadTasksOverrideProvider>,
  );
  await expect
    .element(
      screen.getByText("Linked environment pairing changed; live child status is unverified."),
    )
    .toBeVisible();
  expect(screen.getByText("Active work could not be fully verified.").query()).toBeNull();
  expect(screen.getByRole("button", { name: /Recent stops/ }).query()).toBeNull();

  // Loading with unresolved access/cut hides Recent stops.
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => loadingState,
        getReadAccess: () => ({ readable: false, accessKey: null, actionsSupported: false }),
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
    </ThreadTasksOverrideProvider>,
  );
  await expect.element(screen.getByText("Loading tasks…")).toBeVisible();
  expect(screen.getByRole("button", { name: /Recent stops/ }).query()).toBeNull();

  // Source-partial empty cut keeps the generic verification notice alongside the source notice and allows Recent stops.
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => sourcePartialEmptyState,
        getReadAccess: () => ({ readable: true, accessKey: "op-1", actionsSupported: true }),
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
    </ThreadTasksOverrideProvider>,
  );
  await expect
    .element(screen.getByText("Studio is offline; its live work may be stale."))
    .toBeVisible();
  await expect.element(screen.getByText("Active work could not be fully verified.")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Recent stops", exact: true }))
    .toBeVisible();

  // Complete idle cut shows the empty copy and allows Recent stops.
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => completeIdleState,
        getReadAccess: () => ({ readable: true, accessKey: "op-1", actionsSupported: true }),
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
    </ThreadTasksOverrideProvider>,
  );
  await expect.element(screen.getByText("No running or waiting work")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Recent stops", exact: true }))
    .toBeVisible();

  // Direct read access with action capability off hides Recent stops on an idle cut and shows live
  // summaries without paging controls or page requests when receipts are present on the cut.
  const pageCallsWhenOff: Array<unknown> = [];
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => completeIdleState,
        getReadAccess: () => ({
          readable: true,
          accessKey: "override:local-owner",
          actionsSupported: false,
        }),
        fetchStopPage: async ({ request }) => {
          pageCallsWhenOff.push(request);
          return { _tag: "Success", value: threadTaskStopReceiptFixtures.history };
        },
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
    </ThreadTasksOverrideProvider>,
  );
  expect(screen.getByRole("button", { name: /Recent stops/ }).query()).toBeNull();

  const localWithReceiptState = buildStateFromFixture(threadTasksFixtures.local);
  await screen.rerender(
    <ThreadTasksOverrideProvider
      value={{
        getDirectState: () => localWithReceiptState,
        getReadAccess: () => ({
          readable: true,
          accessKey: "override:local-owner",
          actionsSupported: false,
        }),
        fetchStopPage: async ({ request }) => {
          pageCallsWhenOff.push(request);
          return { _tag: "Success", value: threadTaskStopReceiptFixtures.history };
        },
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
    </ThreadTasksOverrideProvider>,
  );
  await screen.getByRole("button", { name: /Recent stops \(\d+\)/ }).click();
  await expect.element(screen.getByText(/1 refused/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Load history", exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Details", exact: true }).query()).toBeNull();
  expect(pageCallsWhenOff).toEqual([]);
});

it("replays the same requestId after a lost reply, uses a new requestId after a definite failure, and shows the typed stale refusal reason (P2-2)", async () => {
  setup();
  const localEnv = EnvironmentId.make("local-owner");
  const localThread = ThreadId.make("thread");
  const tasksState = buildStateFromFixture(threadTasksFixtures.local);

  const seenRequestIds: string[] = [];
  let attempt = 0;
  const override: ThreadTasksOverride = {
    getDirectState: () => tasksState,
    isActionAllowed: () => true,
    dispatchAction: async (input) => {
      seenRequestIds.push(input.requestId);
      attempt += 1;
      if (attempt === 1) {
        return { _tag: "Failure", error: new Error("WebSocket transport disconnected") };
      }
      if (attempt === 2) {
        return {
          _tag: "Success",
          value: {
            version: 1,
            receipt: {
              ...threadTaskStopReceiptFixtures.history.receipts[0],
              operationId: input.requestId,
              selectionKind: "row",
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
      }
      if (attempt === 3) {
        return {
          _tag: "Failure",
          error: new ThreadTasksError({ reason: "unavailable" }),
        };
      }
      return {
        _tag: "Success",
        value: {
          version: 1,
          receipt: {
            ...threadTaskStopReceiptFixtures.history.receipts[0],
            operationId: input.requestId,
            selectionKind: "row",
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
      if (request.page.kind === "targets") {
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: request.page.operationId,
            revision: 2,
            targets: [
              {
                ordinal: 0,
                rowKey: `${"0".repeat(63)}e`,
                action: "stopNativeChild",
                expectedGeneration: `${"0".repeat(62)}67`,
                outcome: { state: "refused", reason: "stale_generation" },
              },
            ],
          },
        };
      }
      return { _tag: "Success", value: threadTaskStopReceiptFixtures.history };
    },
  };

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider value={override}>
        <AgentPanel
          threadRef={scopeThreadRef(localEnv, localThread)}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>,
  );

  const stopButton = screen.getByRole("button", { name: "Stop native child", exact: true });
  await stopButton.click();
  await expect.element(screen.getByRole("alert")).toBeVisible();

  const retryButton = screen.getByRole("button", { name: "Retry", exact: true });
  await retryButton.click();
  expect(seenRequestIds).toHaveLength(2);
  expect(seenRequestIds[1]).toBe(seenRequestIds[0]);
  await expect
    .element(screen.getByText("Task changed before stopping. Refresh and try again."))
    .toBeVisible();

  // Attempt 3 fails with a definite ThreadTasksError; attempt 4 MUST mint a brand-new requestId.
  await stopButton.click();
  expect(seenRequestIds).toHaveLength(3);
  expect(seenRequestIds[2]).not.toBe(seenRequestIds[1]);
  await expect.element(screen.getByRole("alert")).toBeVisible();

  await retryButton.click();
  expect(seenRequestIds).toHaveLength(4);
  expect(seenRequestIds[3]).not.toBe(seenRequestIds[2]);
});

it("preserves captured selection across generation and Stop all stamp changes and suspends Retry during partial transfer (P2-1)", async () => {
  setup();
  const localEnv = EnvironmentId.make("local-owner");
  const localThread = ThreadId.make("thread");
  const stateA = buildStateFromFixture(threadTasksFixtures.local);
  const queuedRowA = stateA.cut
    ? [...stateA.cut.rows.values()].find((r) => r.kind === "queue" && r.control.kind === "row")
    : undefined;
  if (!queuedRowA || queuedRowA.control.kind !== "row") {
    throw new Error("expected queued row in local fixture");
  }
  const genA = queuedRowA.control.expectedGeneration;
  const genB = "b".repeat(64);
  const stampA = stateA.cut?.stopAll?.actionSetStamp;
  const stampB = "c".repeat(64);
  if (!stampA) throw new Error("expected stopAll stamp in local fixture");

  const framesB: Array<ThreadTasksFrameV1> = threadTasksFixtures.local.frames.map((frame) => {
    if (frame.kind === "rows") {
      return {
        ...frame,
        entries: frame.entries.map((entry) =>
          entry.kind === "row" &&
          entry.row.key === queuedRowA.key &&
          entry.row.control.kind === "row"
            ? {
                ...entry,
                row: {
                  ...entry.row,
                  control: { ...entry.row.control, expectedGeneration: genB },
                },
              }
            : entry,
        ),
      };
    }
    if (frame.kind === "ready" && frame.stopAll !== undefined) {
      return {
        ...frame,
        stopAll: { ...frame.stopAll, actionSetStamp: stampB },
      };
    }
    return frame;
  });
  const stateB = buildStateFromFixture({ ...threadTasksFixtures.local, frames: framesB });
  const receivingStateB = reduceThreadTasks(stateB, {
    kind: "frame",
    connectionId: stateB.connectionId ?? "fixture",
    frame: {
      version: 1,
      epoch: stateB.cut!.epoch,
      revision: stateB.cut!.revision + 1,
      kind: "reset",
      ownerAvailability: "complete",
      totalCount: stateB.cut!.rows.size,
    },
  });

  const calls: Array<{ readonly requestId: string; readonly selection: ThreadTaskSelectionV1 }> =
    [];
  let rowAttempts = 0;
  let stopAllAttempts = 0;

  const renderWithState = (tasksState: ThreadTasksState) => (
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider
        value={{
          getDirectState: () => tasksState,
          isActionAllowed: () => true,
          dispatchAction: async (input) => {
            calls.push({ requestId: input.requestId, selection: input.selection });
            if (input.selection.kind === "row") {
              rowAttempts += 1;
              if (rowAttempts === 1) {
                return {
                  _tag: "Failure",
                  error: new ThreadTasksError({ reason: "unavailable" }),
                };
              }
              return {
                _tag: "Success",
                value: {
                  version: 1,
                  receipt: {
                    ...threadTaskStopReceiptFixtures.history.receipts[0],
                    operationId: input.requestId,
                    selectionKind: "row",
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
            }
            stopAllAttempts += 1;
            if (stopAllAttempts === 1) {
              return {
                _tag: "Failure",
                error: new ThreadTasksError({ reason: "unavailable" }),
              };
            }
            return {
              _tag: "Success",
              value: {
                version: 1,
                receipt: {
                  ...threadTaskStopReceiptFixtures.history.receipts[0],
                  operationId: input.requestId,
                  selectionKind: "all",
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
        }}
      >
        <AgentPanel
          threadRef={scopeThreadRef(localEnv, localThread)}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>
  );

  await using screen = await render(renderWithState(stateA));

  // 1. Trigger a definite retryable failure on row generation A AND on Stop all stamp A.
  await screen.getByRole("button", { name: "Remove", exact: true }).click();
  await screen.getByRole("button", { name: "Stop all", exact: true }).click();
  expect(calls).toHaveLength(2);
  const firstRowCall = calls[0]!;
  const firstAllCall = calls[1]!;

  // 2. Replace row with generation B and Stop all with stamp B.
  await screen.rerender(renderWithState(stateB));

  // Both Retry buttons MUST stay visible for A (not lost on B arrival).
  const retryButtons = screen.getByRole("button", { name: "Retry", exact: true });
  await vi.waitFor(() => expect(retryButtons.elements()).toHaveLength(2));

  // 3. During partial transfer (warm gap), Retry MUST be suspended.
  await screen.rerender(renderWithState(receivingStateB));
  expect(screen.getByRole("button", { name: "Retry", exact: true }).query()).toBeNull();

  // 4. Once cut B is ready again, pressing Retry sends captured generation A / stamp A with fresh UUIDs.
  await screen.rerender(renderWithState(stateB));
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Retry", exact: true }).elements()).toHaveLength(2),
  );
  const [stopAllRetryBtn, rowRetryBtn] = screen
    .getByRole("button", { name: "Retry", exact: true })
    .elements() as [HTMLElement, HTMLElement];
  stopAllRetryBtn.click();
  rowRetryBtn.click();

  await vi.waitFor(() => expect(calls).toHaveLength(4));
  const retryAllCall = calls.find((c, idx) => idx >= 2 && c.selection.kind === "all");
  const retryRowCall = calls.find((c, idx) => idx >= 2 && c.selection.kind === "row");
  expect(retryAllCall).toBeDefined();
  expect(retryAllCall!.requestId).not.toBe(firstAllCall.requestId);
  expect(retryAllCall!.selection).toEqual({ kind: "all", actionSetStamp: stampA });
  expect(retryRowCall).toBeDefined();
  expect(retryRowCall!.requestId).not.toBe(firstRowCall.requestId);
  expect(retryRowCall!.selection.kind === "row" && retryRowCall!.selection.expectedGeneration).toBe(
    genA,
  );
});

it("reports hold-only Stop all disposition, refreshes expanded receipt targets on revision update, and ignores mismatched row.stop operationId (P2-2)", async () => {
  setup();
  const localEnv = EnvironmentId.make("local-owner");
  const localThread = ThreadId.make("thread");
  const opStopAll = "11111111-1111-4111-8111-111111111111";
  const opOldRow = "22222222-2222-4222-8222-222222222222";
  const opNewRow = "33333333-3333-4333-8333-333333333333";

  const baseState = buildStateFromFixture(threadTasksFixtures.local);
  const baseReceipt = [...baseState.cut!.receipts.values()].find(
    (receipt) => receipt.totals.outstanding > 0,
  );
  if (!baseReceipt) throw new Error("missing outstanding receipt in local fixture");
  const opReceipt = baseReceipt.operationId;
  const queuedRow = [...baseState.cut!.rows.values()].find(
    (r) => r.kind === "queue" && r.control.kind === "row",
  );
  if (!queuedRow || queuedRow.control.kind !== "row") throw new Error("missing queued row");

  const makeCutWithReceiptRev = (rev: number, confirmed: number, outstanding: number) =>
    buildStateFromFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) => {
        if (frame.kind !== "rows") return frame;
        return {
          ...frame,
          entries: frame.entries.map((entry) => {
            if (entry.kind === "row" && entry.row.key === queuedRow.key) {
              return {
                ...entry,
                row: {
                  ...entry.row,
                  // Existing row.stop belongs to an OLDER operation (opOldRow), NOT opNewRow!
                  stop: {
                    operationId: opOldRow,
                    outcome: { state: "confirmed", disposition: "held" },
                  },
                },
              };
            }
            if (entry.kind === "receipt" && entry.receipt.operationId === opReceipt) {
              return {
                ...entry,
                receipt: {
                  ...entry.receipt,
                  revision: rev,
                  settled: outstanding === 0,
                  totals: {
                    accepted: 0,
                    outstanding,
                    confirmed,
                    ended: 0,
                    refused: 0,
                    unsupported: 0,
                    failed: 0,
                  },
                },
              };
            }
            return entry;
          }),
        };
      }),
    });

  let targetRevision = baseReceipt.revision + 1;
  const fetchStopPage: NonNullable<ThreadTasksOverride["fetchStopPage"]> = async ({ request }) => {
    if (request.page.kind === "targets") {
      if (request.page.operationId === opStopAll) {
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: opStopAll,
            revision: 1,
            targets: [
              {
                ordinal: 0,
                rowKey: queuedRow.key,
                action: "removeQueued",
                expectedGeneration:
                  queuedRow.control.kind === "row"
                    ? queuedRow.control.expectedGeneration
                    : "a".repeat(64),
                outcome: { state: "confirmed", disposition: "held" },
              },
            ],
          },
        };
      }
      if (request.page.operationId === opNewRow) {
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: opNewRow,
            revision: 1,
            targets: [
              {
                ordinal: 0,
                rowKey: queuedRow.key,
                action: "removeQueued",
                expectedGeneration:
                  queuedRow.control.kind === "row"
                    ? queuedRow.control.expectedGeneration
                    : "a".repeat(64),
                outcome: { state: "refused", reason: "stale_generation" },
              },
            ],
          },
        };
      }
      const value: ThreadTaskStopPageV1 = {
        version: 1,
        kind: "targets",
        operationId: request.page.operationId,
        revision: targetRevision,
        targets: [
          {
            ordinal: 0,
            rowKey: queuedRow.key,
            action: "stopNativeChild",
            expectedGeneration: "a".repeat(64),
            outcome:
              targetRevision === baseReceipt.revision + 1
                ? {
                    state: "outstanding",
                    reason: "awaiting_provider",
                    canSend: false,
                    canSettle: false,
                  }
                : { state: "confirmed", disposition: "held" },
          },
        ],
      };
      return { _tag: "Success", value };
    }
    return { _tag: "Success", value: threadTaskStopReceiptFixtures.history };
  };

  const renderState = (tasksState: ThreadTasksState) => (
    <AppAtomRegistryProvider>
      <ThreadTasksOverrideProvider
        value={{
          getDirectState: () => tasksState,
          isActionAllowed: () => true,
          dispatchAction: async (input) => {
            if (input.selection.kind === "all") {
              return {
                _tag: "Success",
                value: {
                  version: 1,
                  receipt: {
                    ...threadTaskStopReceiptFixtures.history.receipts[0],
                    operationId: opStopAll,
                    revision: 1,
                    selectionKind: "all",
                    settled: true,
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
            }
            return {
              _tag: "Success",
              value: {
                version: 1,
                receipt: {
                  ...threadTaskStopReceiptFixtures.history.receipts[0],
                  operationId: opNewRow,
                  revision: 1,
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
          fetchStopPage,
        }}
      >
        <AgentPanel
          threadRef={scopeThreadRef(localEnv, localThread)}
          config={null}
          projectPath={null}
          environmentLabel="Local"
          compactDisabled
          compactTarget={null}
          onCompact={() => undefined}
        />
      </ThreadTasksOverrideProvider>
    </AppAtomRegistryProvider>
  );

  await using screen = await render(
    renderState(makeCutWithReceiptRev(baseReceipt.revision + 1, 0, 1)),
  );

  // 1. Hold-only Stop all reports "1 held" instead of generic "1 confirmed".
  await screen.getByRole("button", { name: "Stop all", exact: true }).click();
  await expect.element(screen.getByText(/Stop all: 1 held/)).toBeVisible();

  // 2. Row Remove receipt opNewRow MUST NOT read earlier row.stop (opOldRow: "Held"); it must resolve opNewRow's stale refusal.
  await screen.getByRole("button", { name: "Remove", exact: true }).click();
  await expect
    .element(screen.getByText("Task changed before stopping. Refresh and try again."))
    .toBeVisible();

  // 3. Expanded receipt automatically refreshes targets when receipt revision advances.
  await screen.getByRole("button", { name: /Recent stops/ }).click();
  await screen
    .getByRole("listitem")
    .filter({ hasText: "1 waiting" })
    .first()
    .getByRole("button", { name: "Details", exact: true })
    .click();
  await expect.element(screen.getByText("Waiting for the agent")).toBeVisible();

  targetRevision = baseReceipt.revision + 2;
  await screen.rerender(renderState(makeCutWithReceiptRev(baseReceipt.revision + 2, 1, 0)));
  await expect.element(screen.getByText("Held in queue")).toBeVisible();
  expect(screen.getByText("Waiting for the agent").query()).toBeNull();
});

it("windows paginated Recent stops receipts and targets and keeps focus inside the disclosure across page loads (P2-4)", async () => {
  setup();
  const environmentId = EnvironmentId.make("local-owner");
  const threadId = ThreadId.make("thread");
  const threadRef = scopeThreadRef(environmentId, threadId);
  const localState = buildStateFromFixture(threadTasksFixtures.local);

  const decodeStopPage = Schema.decodeUnknownSync(ThreadTaskStopPageV1);
  const makeEncodedReceipt = (index: number) => ({
    operationId: `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
    revision: 1,
    requestedAt: "2026-01-01T09:00:00.000Z",
    selectionKind: "all" as const,
    settled: true,
    totals: {
      accepted: 0,
      outstanding: 0,
      confirmed: index + 1,
      ended: 0,
      refused: 0,
      unsupported: 0,
      failed: 0,
    },
  });
  const makeTarget = (ordinal: number) => ({
    ordinal,
    rowKey: (ordinal + 1).toString(16).padStart(64, "0"),
    action: "removeQueued" as const,
    expectedGeneration: (ordinal + 100).toString(16).padStart(64, "0"),
    outcome: { state: "confirmed" as const, disposition: "removed" as const },
  });

  // Schema-legal page size (<= 20 per page) across 3 history pages and 3 target pages.
  const historyPages = [
    decodeStopPage({
      version: 1,
      kind: "history",
      cursor: "hist-2",
      receipts: Array.from({ length: 20 }, (_, i) => makeEncodedReceipt(i + 1)),
    }),
    decodeStopPage({
      version: 1,
      kind: "history",
      cursor: "hist-3",
      receipts: Array.from({ length: 20 }, (_, i) => makeEncodedReceipt(i + 21)),
    }),
    decodeStopPage({
      version: 1,
      kind: "history",
      receipts: Array.from({ length: 20 }, (_, i) => makeEncodedReceipt(i + 41)),
    }),
  ];
  const targetPagesFor = (operationId: string) => [
    decodeStopPage({
      version: 1,
      kind: "targets",
      operationId,
      revision: 5,
      cursor: "tgt-2",
      targets: Array.from({ length: 20 }, (_, i) => makeTarget(i)),
    }),
    decodeStopPage({
      version: 1,
      kind: "targets",
      operationId,
      revision: 5,
      cursor: "tgt-3",
      targets: Array.from({ length: 20 }, (_, i) => makeTarget(i + 20)),
    }),
    decodeStopPage({
      version: 1,
      kind: "targets",
      operationId,
      revision: 5,
      targets: Array.from({ length: 20 }, (_, i) => makeTarget(i + 40)),
    }),
  ];

  const fetchStopPage: NonNullable<ThreadTasksOverride["fetchStopPage"]> = async ({ request }) => {
    if (request.page.kind === "history") {
      const idx = request.page.cursor === "hist-3" ? 2 : request.page.cursor === "hist-2" ? 1 : 0;
      return { _tag: "Success", value: historyPages[idx]! };
    }
    const pages = targetPagesFor(request.page.operationId);
    const idx = request.page.cursor === "tgt-3" ? 2 : request.page.cursor === "tgt-2" ? 1 : 0;
    return { _tag: "Success", value: pages[idx]! };
  };

  await using screen = await render(
    <div style={{ height: 520, width: 380, display: "flex", flexDirection: "column" }}>
      <AppAtomRegistryProvider>
        <ThreadTasksOverrideProvider
          value={{
            getDirectState: () => localState,
            isActionAllowed: () => true,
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
      </AppAtomRegistryProvider>
    </div>,
  );

  await screen.getByRole("button", { name: /Recent stops/ }).click();
  await screen.getByRole("button", { name: "Load history", exact: true }).click();
  const loadEarlierBtn = screen.getByRole("button", { name: "Load earlier stops", exact: true });
  await expect.element(loadEarlierBtn).toBeVisible();
  const disclosure = screen.container.querySelector("[data-tasks-recent-stops]");
  expect(disclosure).not.toBeNull();
  expect(disclosure!.contains(document.activeElement)).toBe(true);

  // Page 2 -> Page 3 (final page) across 3 schema-legal 20-item history pages.
  await loadEarlierBtn.click();
  await expect
    .element(screen.getByRole("button", { name: "First page", exact: true }))
    .toBeVisible();
  expect(disclosure!.contains(document.activeElement)).toBe(true);
  await loadEarlierBtn.click();
  await vi.waitFor(() => {
    expect(
      screen.getByRole("button", { name: "Load earlier stops", exact: true }).query(),
    ).toBeNull();
  });
  expect(disclosure!.contains(document.activeElement)).toBe(true);
  const mountedReceipts = disclosure!.querySelectorAll(
    "[data-tasks-receipt-item], :scope > ul > li",
  ).length;
  expect(mountedReceipts).toBeGreaterThan(0);
  expect(mountedReceipts).toBeLessThan(20);
  // First page returns to page 1.
  await screen.getByRole("button", { name: "First page", exact: true }).click();
  await expect.element(loadEarlierBtn).toBeVisible();

  // Expand the first receipt and walk 3 schema-legal 20-item target pages.
  await screen.getByRole("button", { name: "Details", exact: true }).first().click();
  const loadMoreTargetsBtn = screen.getByRole("button", {
    name: "Load more outcomes",
    exact: true,
  });
  await expect.element(loadMoreTargetsBtn).toBeVisible();
  await loadMoreTargetsBtn.click();
  await expect.element(loadMoreTargetsBtn).toBeVisible();
  await loadMoreTargetsBtn.click();
  await vi.waitFor(() => {
    expect(
      screen.getByRole("button", { name: "Load more outcomes", exact: true }).query(),
    ).toBeNull();
  });
  expect(disclosure!.contains(document.activeElement)).toBe(true);
  const mountedTargets = disclosure!.querySelectorAll(
    "[data-tasks-receipt-target], ul ul > li",
  ).length;
  expect(mountedTargets).toBeGreaterThan(0);
  expect(mountedTargets).toBeLessThan(20);
  // First page returns target view to page 1.
  await screen.getByRole("button", { name: "First page", exact: true }).click();
  await expect.element(loadMoreTargetsBtn).toBeVisible();
});

it("forwards revision to receipt target queries, restarts page 1 on mid-pagination revision change, and lets navigation return to First page (R2-3)", async () => {
  setup();
  const environmentId = EnvironmentId.make("local-owner");
  const threadId = ThreadId.make("thread");
  const threadRef = scopeThreadRef(environmentId, threadId);
  const localState = buildStateFromFixture(threadTasksFixtures.local);
  const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
  const requestedPages: Array<{ readonly cursor?: string; readonly revision?: number }> = [];
  let revBumped = false;

  const fetchStopPage: NonNullable<ThreadTasksOverride["fetchStopPage"]> = async ({
    request,
    revision,
  }) => {
    if (request.page.kind === "targets") {
      requestedPages.push({
        ...(request.page.cursor === undefined ? {} : { cursor: request.page.cursor }),
        ...(revision === undefined ? {} : { revision }),
      });
      if (request.page.cursor === "ord-2" && !revBumped) {
        revBumped = true;
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: request.page.operationId,
            revision: baseReceipt.revision + 1,
            targets: [
              {
                ordinal: 2,
                rowKey: "c".repeat(64),
                action: "removeQueued",
                outcome: { state: "confirmed", disposition: "removed" },
              },
            ],
          },
        };
      }
      if (revBumped) {
        if (request.page.cursor === "ord-3") {
          return {
            _tag: "Success",
            value: {
              version: 1,
              kind: "targets",
              operationId: request.page.operationId,
              revision: baseReceipt.revision + 1,
              targets: [
                {
                  ordinal: 2,
                  rowKey: "e".repeat(64),
                  action: "stopNativeChild",
                  outcome: { state: "unsupported", reason: "peer_unsupported" },
                },
              ],
            },
          };
        }
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: request.page.operationId,
            revision: baseReceipt.revision + 1,
            cursor: "ord-3",
            targets: [
              {
                ordinal: 0,
                rowKey: "d".repeat(64),
                action: "holdQueued",
                outcome: { state: "confirmed", disposition: "held" },
              },
            ],
          },
        };
      }
      return {
        _tag: "Success",
        value: {
          version: 1,
          kind: "targets",
          operationId: request.page.operationId,
          revision: baseReceipt.revision,
          cursor: "ord-2",
          targets: [
            {
              ordinal: 0,
              rowKey: "a".repeat(64),
              action: "interruptTurn",
              outcome: { state: "refused", reason: "stale_generation" },
            },
          ],
        },
      };
    }
    return {
      _tag: "Success",
      value: { version: 1, kind: "history", receipts: [baseReceipt] },
    };
  };

  await using screen = await render(
    <div style={{ height: 520, width: 380, display: "flex", flexDirection: "column" }}>
      <AppAtomRegistryProvider>
        <ThreadTasksOverrideProvider
          value={{
            getDirectState: () => localState,
            isActionAllowed: () => true,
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
      </AppAtomRegistryProvider>
    </div>,
  );

  await screen.getByRole("button", { name: /Recent stops/ }).click();
  await screen.getByRole("button", { name: "Details", exact: true }).first().click();
  await expect.element(screen.getByText(/Task changed before stopping/)).toBeVisible();
  await screen.getByRole("button", { name: "Load more outcomes", exact: true }).click();
  // Mid-pagination revision bump discards the orphan suffix ("Removed from queue") and reloads page 1 ("Held in queue").
  await expect.element(screen.getByText("Held in queue")).toBeVisible();
  expect(screen.getByText("Removed from queue").query()).toBeNull();
  expect(screen.getByText(/Task changed before stopping/).query()).toBeNull();
  expect(requestedPages).toEqual([
    { revision: baseReceipt.revision },
    { cursor: "ord-2", revision: baseReceipt.revision },
    { revision: baseReceipt.revision + 1 },
  ]);
  // Same-revision page 2 replaces page 1 (bounded) and First page returns to page 1.
  await screen.getByRole("button", { name: "Load more outcomes", exact: true }).click();
  await expect
    .element(screen.getByText(/The linked environment does not support this stop action yet/))
    .toBeVisible();
  expect(screen.getByText("Held in queue").query()).toBeNull();
  await screen.getByRole("button", { name: "First page", exact: true }).click();
  await expect.element(screen.getByText("Held in queue")).toBeVisible();
});

const ENV_ID = EnvironmentId.make("tools-owner");
const THREAD_A = ThreadId.make("thread-tools-fixture");
const THREAD_B = ThreadId.make("thread-tools-second");

function makePanel(environmentLabel = "Local"): AgentPanelData {
  const panel = selectAgentPanel({
    projection: null,
    shell: {
      title: "Tools test thread",
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-5",
      },
      activeProviderThreadId: null,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
    },
    config: null,
    projectPath: "/work/t3code",
    environmentLabel,
  });
  if (panel === null) {
    throw new Error("Expected AgentPanel fixture");
  }
  return panel;
}

function setupToolsAndContext(
  options: {
    readonly panel?: AgentPanelData;
    readonly directState?: ThreadToolsReadState;
    readonly linkedState?: ThreadToolsReadState;
    readonly onRefresh?: () => void;
    readonly canEditContextPolicy?: boolean;
    readonly onSavePolicy?: (
      contextPolicy: ThreadContextPolicy | null,
      commandId: CommandId,
    ) => Promise<SaveThreadContextPolicyResult>;
  } = {},
) {
  mockState.panel = options.panel ?? makePanel();
  mockState.directToolsAtom = Atom.make<ThreadToolsReadState>(
    options.directState ?? { status: "collapsed" },
  );
  mockState.linkedToolsAtom = Atom.make<ThreadToolsReadState>(
    options.linkedState ?? { status: "linked" },
  );
  mockState.expandedReads = [];
  mockState.refreshCalls = 0;
  mockState.onRefresh = options.onRefresh ?? (() => {});
  mockState.canEditContextPolicy = options.canEditContextPolicy ?? false;
  mockState.contextPolicyEnabledChecks = [];
  mockState.savedPolicies = [];
  mockState.onSavePolicy = options.onSavePolicy ?? (async () => ({ ok: true as const }));
}

function directPanelElement(threadRef: ScopedThreadRef, widthPx?: number) {
  const panel = (
    <AgentPanel
      key={scopedThreadKey(threadRef)}
      threadRef={threadRef}
      config={null}
      projectPath="/work/t3code"
      environmentLabel="Local"
      compactDisabled={true}
      compactTarget={null}
      onCompact={() => {}}
    />
  );
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      {widthPx === undefined ? (
        <div style={{ height: 700, width: 420 }}>{panel}</div>
      ) : (
        <div data-testid="tools-frame" style={{ height: 700, width: widthPx }}>
          {panel}
        </div>
      )}
    </RegistryContext.Provider>
  );
}

function assertNoSwitchesOrResets() {
  expect(document.querySelectorAll('[role="switch"], input[type="checkbox"]').length).toBe(0);
  expect(document.body.textContent).not.toContain("Reset to default");
}

describe("AgentPanel read-only Tools section", () => {
  it("stays collapsed by default with zero reads, renders ownerWarm details, keeps focus on Refresh with status announcements, and resets on thread switch", async () => {
    const ownerWarm = threadToolsReadFixtures.ownerWarm.state.snapshot;
    const updatedWarm: ThreadToolsSnapshot = {
      ...ownerWarm,
      sampledAt: ownerWarm.sampledAt + 60_000,
    };
    setupToolsAndContext({
      directState: { status: "ready", snapshot: ownerWarm },
      onRefresh: () => {
        appAtomRegistry.set(mockState.directToolsAtom!, {
          status: "loading",
          previous: ownerWarm,
        });
      },
    });

    const refA: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    const refB: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_B };
    await using screen = await render(directPanelElement(refA));

    // Collapsed by default: zero expanded reads, no Refresh button, no switch controls.
    const disclosure = screen.getByRole("button", { name: "Tools", exact: true });
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(mockState.expandedReads).toHaveLength(0);
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    assertNoSwitchesOrResets();

    // Expand via keyboard focus & click.
    (disclosure.element() as HTMLButtonElement).focus();
    expect(document.activeElement).toBe(disclosure.element());
    await disclosure.click();
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(disclosure.element());
    expect(mockState.expandedReads.length).toBeGreaterThan(0);

    // Policy, caution, connection, capabilities (no false diff for unknown backgroundWait), forge, device readiness.
    await expect.element(screen.getByText("Tools are read-only in this release.")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "The setting applies to new calls. The agent may still show an older list.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText("Connected", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Next connection changes")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Deferred (tool search)", { exact: false }))
      .toBeVisible();

    // Expand a T3 tool group and verify per-tool metadata.
    const browserGroup = screen.getByRole("button", { name: /Browser preview/ });
    await browserGroup.click();
    await expect.element(screen.getByText("preview_status", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Call gate: Conditional at call time", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Requires: Browser host ready", { exact: true }))
      .toBeVisible();

    // Owner provider section: driver, delivery, observation times, mixed init list count, familiar names, MCP & plugin.
    await expect.element(screen.getByText("Provider tools", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Claude HTTP with tool search")).toBeVisible();
    await expect
      .element(screen.getByText("12 entries in provider init list (may include MCP tools)"))
      .toBeVisible();
    await expect.element(screen.getByText("Reported familiar names: read, glob")).toBeVisible();
    await vi.waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("span")).filter(
          (node) => node.children.length === 0 && node.textContent?.startsWith("Observed "),
        ).length,
      ).toBe(2),
    );
    await expect.element(screen.getByText(/^Available \(/)).toBeVisible();
    await expect.element(screen.getByText("@scope/name:connector", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Server 2", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("plugin@marketplace", { exact: true })).toBeVisible();
    assertNoSwitchesOrResets();

    // Refresh button is separately focusable, stays focused while aria-disabled during refresh, and announces status.
    const refreshButton = screen.getByRole("button", { name: "Refresh", exact: true });
    expect(refreshButton.element()).not.toBe(disclosure.element());
    (refreshButton.element() as HTMLButtonElement).focus();
    await refreshButton.click();
    expect(mockState.refreshCalls).toBe(1);
    await expect.element(refreshButton).toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(refreshButton.element());
    // Clicking while aria-disabled is a no-op and keeps focus.
    await refreshButton.click({ force: true });
    expect(mockState.refreshCalls).toBe(1);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Refreshing tools…");
    // Sampled view remains visible while refreshing, explicitly labeled as an earlier sample with generation.
    await expect.element(screen.getByText(/Earlier sample.*#4/)).toBeVisible();
    await expect.element(screen.getByText("Browser preview")).toBeVisible();

    // Finish refresh: Refresh clears aria-disabled, retains focus, and announces updated time.
    appAtomRegistry.set(mockState.directToolsAtom!, { status: "ready", snapshot: updatedWarm });
    await expect.element(refreshButton).not.toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(refreshButton.element());
    await expect.element(screen.getByRole("status")).toMatchTextContent(/Tools updated/);

    // Switching thread (via keyed AgentPanel) resets Tools to collapsed with zero new reads for thread B.
    mockState.expandedReads = [];
    await screen.rerender(directPanelElement(refB));
    const disclosureB = screen.getByRole("button", { name: "Tools", exact: true });
    await expect.element(disclosureB).toHaveAttribute("aria-expanded", "false");
    expect(mockState.expandedReads).toHaveLength(0);
  });

  it("omits the provider block for non-owner roles (scopedDirect, teamViewer, teamOperator)", async () => {
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    const narrowFixtures = [
      threadToolsReadFixtures.scopedDirect,
      threadToolsReadFixtures.teamViewer,
      threadToolsReadFixtures.teamOperator,
    ] as const;

    setupToolsAndContext({ directState: narrowFixtures[0].state });
    await using screen = await render(directPanelElement(ref));
    await screen.getByRole("button", { name: "Tools", exact: true }).click();

    for (const fixture of narrowFixtures) {
      appAtomRegistry.set(mockState.directToolsAtom!, fixture.state);
      await expect.element(screen.getByText("T3 tool groups", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("Provider tools")).not.toBeInTheDocument();
      await expect.element(screen.getByText("@scope/name:connector")).not.toBeInTheDocument();
      assertNoSwitchesOrResets();
    }
  });

  it("distinguishes stopped/unattached, observed-empty vs unknown provider details, policy error, device unavailable, stale, future descriptors, and capability diffs", async () => {
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    setupToolsAndContext({ directState: threadToolsReadFixtures.stopped.state });
    await using screen = await render(directPanelElement(ref));
    await screen.getByRole("button", { name: "Tools", exact: true }).click();

    // 1. Stopped/unattached: explicit no-attachment label + unknown provider details.
    await expect
      .element(screen.getByText("No active T3 tool connection", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Next connection", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: /Browser preview/ }).click();
    await expect
      .element(screen.getByText("Hidden: No active T3 tool connection", { exact: true }))
      .toBeVisible();
    await vi.waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("p")).filter(
          (node) => node.textContent === "Provider details unavailable",
        ).length,
      ).toBe(3),
    );

    // 2. Observed empty provider collections are distinct from unknown.
    const ownerWarm = threadToolsReadFixtures.ownerWarm.state.snapshot;
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "ready",
      snapshot: {
        ...ownerWarm,
        attachment: {
          ...ownerWarm.attachment,
          nextAttachment: { ...ownerWarm.attachment.nextAttachment, browser: "withheld" },
        },
        provider: {
          ...ownerWarm.provider,
          native: { coverage: "observed", knownNames: [] },
          mcp: { coverage: "observed", servers: [] },
          extensions: { coverage: "observed", plugins: [] },
        },
      },
    });
    await expect.element(screen.getByText("No native tools observed.")).toBeVisible();
    await expect.element(screen.getByText("No provider MCP servers observed.")).toBeVisible();
    await expect.element(screen.getByText("No extensions observed.")).toBeVisible();
    await expect.element(screen.getByText("Browser: Granted → Withheld")).toBeVisible();

    // 3. Policy error shows warning & Unknown choice while keeping groups visible.
    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.policyError.state);
    await expect
      .element(
        screen.getByText(
          "Tool settings could not be verified. Registered groups and connection details are still shown.",
        ),
      )
      .toBeVisible();

    // 4. Device unavailable warning appears alongside granted device capability.
    appAtomRegistry.set(
      mockState.directToolsAtom!,
      threadToolsReadFixtures.deviceUnavailable.state,
    );
    await expect.element(screen.getByText("Device host is unavailable.")).toBeVisible();
    await expect.element(screen.getByText("Devices: Granted", { exact: true })).toBeVisible();

    // 5. Stale state shows warning with historical sample time & connection generation + Refresh.
    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.stale.state);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Showing an earlier sample. Refresh for the latest tools.");
    await expect.element(screen.getByText(/Earlier sample.*#4/)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Refresh", exact: true }))
      .toBeEnabled();

    // 5b. Disconnected/error with previous snapshot also explicitly labels the retained sample as historical.
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "error",
      reason: "unavailable",
      previous: ownerWarm,
    });
    await expect.element(screen.getByText(/Earlier sample.*#4/)).toBeVisible();

    // 6. Future descriptors show reader-local omission count.
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "ready",
      snapshot: threadToolsFutureDescriptorFixture.expected,
    });
    await expect
      .element(screen.getByText("2 newer tools or groups were omitted by this client."))
      .toBeVisible();

    // 7. Out-of-range timestamps accepted by the codec omit the time without breaking inventory or Refresh.
    const outOfRangeSnapshot: ThreadToolsSnapshot = {
      ...ownerWarm,
      sampledAt: 8_640_000_000_000_001,
      catalog: { ...ownerWarm.catalog, listReturnedAt: 8_640_000_000_000_001 },
    };
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "ready",
      snapshot: outOfRangeSnapshot,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent("Tools loaded.");
    await expect.element(screen.getByText("Browser preview")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Refresh", exact: true }))
      .toBeEnabled();

    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "stale",
      snapshot: outOfRangeSnapshot,
    });
    await expect
      .element(screen.getByText("Earlier sample (sample time unknown, connection #4). Not live."))
      .toBeVisible();
    assertNoSwitchesOrResets();
  });

  it("handles unsupported, forbidden, and readTimeout with focus preserved across Retry", async () => {
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    setupToolsAndContext({
      directState: threadToolsReadFixtures.unsupported.state,
      onRefresh: () => {
        appAtomRegistry.set(mockState.directToolsAtom!, { status: "loading" });
      },
    });
    await using screen = await render(directPanelElement(ref));
    await screen.getByRole("button", { name: "Tools", exact: true }).click();

    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Update this environment's T3 Code server to inspect thread tools.");
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();

    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.withoutReadScope.state);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("This connection does not have permission to inspect thread tools.");
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    // Temporary session lookup failure is distinct from forbidden and keeps Retry available.
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "error",
      reason: "permission_check_failed",
    });
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Could not verify session permissions. Retry to check again.");
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();

    // Read timeout shows error and preserves focus on Retry across retry attempt.
    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.readTimeout.state);
    await expect.element(screen.getByText("Reading thread tools timed out.")).toBeVisible();
    const retryButton = screen.getByRole("button", { name: "Retry", exact: true });
    (retryButton.element() as HTMLButtonElement).focus();
    await retryButton.click();
    expect(mockState.refreshCalls).toBe(1);
    await expect.element(retryButton).toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(retryButton.element());
    // Clicking Retry again while loading is ignored.
    await retryButton.click({ force: true });
    expect(mockState.refreshCalls).toBe(1);

    // Second error keeps focus on Retry.
    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.readTimeout.state);
    await expect.element(retryButton).not.toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(retryButton.element());

    // Recovering to ready keeps keyboard focus on the same stable action button (now labeled Refresh).
    const actionElement = retryButton.element();
    appAtomRegistry.set(mockState.directToolsAtom!, threadToolsReadFixtures.ownerWarm.state);
    await expect.element(screen.getByRole("status")).toMatchTextContent(/Tools updated/);
    const recoveredRefreshButton = screen.getByRole("button", { name: "Refresh", exact: true });
    expect(recoveredRefreshButton.element()).toBe(actionElement);
    expect(document.activeElement).toBe(actionElement);

    // Provider-native child attribution notice and unattributable unknown state.
    appAtomRegistry.set(mockState.directToolsAtom!, {
      status: "ready",
      snapshot: threadToolsReadFixtures.ownerWarm.state.snapshot,
      attribution: {
        kind: "owning_thread",
        ownerThreadId: THREAD_A,
        ownerTitle: "Parent build thread",
      },
    });
    await expect
      .element(
        screen.getByText(
          "Showing tool connection and policy from owning thread: Parent build thread",
        ),
      )
      .toBeVisible();

    appAtomRegistry.set(mockState.directToolsAtom!, { status: "unattributable" });
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "Tool details are unavailable because this provider subagent is not linked to an owning thread.",
      );
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    assertNoSwitchesOrResets();
  });

  it("renders LinkedAgentPanel summary and olderPeer unknown without RPCs, Refresh, or Default badge", async () => {
    const target: LinkedThreadTarget = {
      viaEnvironmentId: EnvironmentId.make("local-host"),
      environmentId: ENV_ID,
      threadId: THREAD_A,
      label: "Build Box",
      title: "Linked Tools Thread",
    };
    setupToolsAndContext({ linkedState: threadToolsReadFixtures.linked.state });
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ height: 700, width: 380 }}>
          <LinkedAgentPanel target={target} />
        </div>
      </RegistryContext.Provider>,
    );

    const disclosure = screen.getByRole("button", { name: "Tools", exact: true });
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();

    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Showing the tool policy summary from this linked preview.");
    await expect.element(screen.getByText("Browser preview", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("1 other saved group is off (newer server version)."))
      .toBeVisible();
    await expect
      .element(screen.getByText("Open this thread on Build Box to inspect full tool details."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Provider tools")).not.toBeInTheDocument();
    expect(mockState.expandedReads).toHaveLength(0);

    // Older peer with absent summary shows unknown with NO Default badge and NO Refresh button.
    appAtomRegistry.set(mockState.linkedToolsAtom!, threadToolsReadFixtures.olderPeer.state);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Tool settings are unknown from this linked preview.");
    await expect.element(screen.getByText("Default", { exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    assertNoSwitchesOrResets();
  });

  it("fits narrow (300px) and wide (720px) widths without horizontal overflow", async () => {
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    setupToolsAndContext({ directState: threadToolsReadFixtures.ownerWarm.state });
    await using screen = await render(directPanelElement(ref, 300));
    await screen.getByRole("button", { name: "Tools", exact: true }).click();
    await screen.getByRole("button", { name: /Browser preview/ }).click();

    const checkNoOverflow = async () => {
      const frame = page.getByTestId("tools-frame").element() as HTMLElement;
      await vi.waitFor(() => {
        expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth + 1);
      });
    };
    await checkNoOverflow();

    await screen.rerender(directPanelElement(ref, 720));
    await checkNoOverflow();

    // Keyboard collapse keeps focus on disclosure button.
    const disclosure = screen.getByRole("button", { name: "Tools", exact: true });
    (disclosure.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(disclosure.element());
  });
});

function makeContextPolicyPanel(options: {
  readonly capability?: ContextPolicyCapability;
  readonly driver?: string;
  readonly effectiveContextPolicy?: OrchestrationV2ThreadProjection["effectiveContextPolicy"];
  readonly threadContextPolicy?: ThreadContextPolicy;
  readonly threadContextPolicyRevision?: CommandId;
  readonly binding?: OrchestrationV2ProviderThread["contextPolicyBinding"];
  readonly linked?: boolean;
  readonly maxTokens?: number;
  readonly usedTokens?: number;
  readonly observedThreshold?: number;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly projectDefault?: OrchestrationV2ThreadProjection["thread"]["contextPolicy"];
}): AgentPanelData {
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00Z");
  const instanceId = ProviderInstanceId.make("codex");
  const activeThreadId = ProviderThreadId.make("pt-1");
  const sessionId = ProviderSessionId.make("sess-1");
  const projectId = ProjectId.make("proj-1");
  const driver = ProviderDriverKind.make(options.driver ?? "codex");
  const liveSelection = { instanceId, model: "gpt-5.4" };
  const threadSelection = options.modelSelection ?? liveSelection;
  const pt: OrchestrationV2ProviderThread = {
    id: activeThreadId,
    driver,
    providerInstanceId: instanceId,
    providerSessionId: sessionId,
    appThreadId: THREAD_A,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { modelSelection: liveSelection },
    contextUsage:
      options.maxTokens === undefined
        ? null
        : {
            usedTokens: options.usedTokens ?? 50_000,
            maxTokens: options.maxTokens,
            ...(options.observedThreshold === undefined
              ? {}
              : { autoCompactThreshold: options.observedThreshold }),
          },
    ...(options.binding === undefined ? {} : { contextPolicyBinding: options.binding }),
  };
  const projection = {
    thread: {
      id: THREAD_A,
      projectId,
      title: "Policy thread",
      providerInstanceId: threadSelection.instanceId,
      modelSelection: threadSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        rootThreadId: THREAD_A,
        depth: 0,
        relationshipToParent: null,
        creationReason: null,
      },
      forkedFrom: null,
      activeProviderThreadId: activeThreadId,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
      ...(options.threadContextPolicy === undefined
        ? {}
        : { contextPolicy: options.threadContextPolicy }),
      ...(options.threadContextPolicyRevision === undefined
        ? {}
        : { contextPolicyRevision: options.threadContextPolicyRevision }),
    },
    providerThreads: [pt],
    providerTurns: [],
    runs: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    contextTransfers: [],
    checkpoints: [],
    tasks: [],
    updatedAt: now,
    ...(options.effectiveContextPolicy === undefined
      ? {}
      : { effectiveContextPolicy: options.effectiveContextPolicy }),
  } as unknown as OrchestrationV2ThreadProjection;

  const panel = options.linked
    ? selectAgentPanel({
        connection: "linked",
        environmentLabel: "Linked Box",
        projection,
      })
    : selectAgentPanel({
        projection,
        shell: null,
        projectPath: "/work/t3code",
        environmentLabel: "Local",
        config: {
          environment: {
            capabilities: { threadUsageTotals: true, threadContextPolicy: true },
          },
          providers: [
            {
              instanceId,
              driver,
              displayName: driver === "claudeAgent" ? "Claude Code" : "Codex",
              models: [],
              auth: { status: "authenticated" },
              capabilities: {
                context: {
                  usageReporting: "live",
                  manualCompaction: true,
                  ...(options.capability === undefined
                    ? {}
                    : {
                        autoCompaction: {
                          mode: options.capability.mode,
                          threadPolicy: options.capability,
                        },
                      }),
                },
              },
            },
          ],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides:
              options.projectDefault !== undefined &&
              options.projectDefault.mode !== "providerDefaults"
                ? {
                    [projectId]: {
                      contextPolicy: options.projectDefault,
                      contextPolicyRevision: "rev-proj-1",
                    },
                  }
                : {},
          },
        },
      });
  if (panel === null) throw new Error("Expected context policy AgentPanel fixture");
  return panel;
}

describe("AgentPanel Context Policy controls", () => {
  it("edits a threshold via keyboard and pointer drag, takes a fresh CommandId after definite refusal with form-level fallback, and reuses CommandId only after an unknown outcome", async () => {
    let attempt = 0;
    const panel = makeContextPolicyPanel({
      capability: {
        mode: "native",
        thresholds: 1,
        canDisableRoutine: false,
        scope: "session",
        applies: "nextSession",
        limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
      },
      maxTokens: 200_000,
      usedTokens: 60_000,
      effectiveContextPolicy: {
        key: { source: "baseline" },
      },
    });
    setupToolsAndContext({
      panel,
      canEditContextPolicy: true,
      onSavePolicy: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            outcome: "rejected",
            message: "Background threshold rejected by server",
          };
        }
        if (attempt === 2) {
          return {
            ok: false,
            outcome: "unknown",
            message: "Connection interrupted while saving",
          };
        }
        return { ok: true };
      },
    });
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    await using screen = await render(directPanelElement(ref, 320));

    // Collapsed by default: zero switches or sliders until opened, zero Tools reads.
    assertNoSwitchesOrResets();
    expect(mockState.expandedReads).toHaveLength(0);

    // Open Edit policy disclosure.
    const editBtn = screen.getByRole("button", { name: "Edit policy", exact: true });
    await editBtn.click();
    await expect
      .element(screen.getByRole("button", { name: "Close", exact: true }))
      .toHaveAttribute("aria-expanded", "true");

    // Provider lacks canDisableRoutine -> shows Custom threshold switch + exact required help text.
    await expect
      .element(
        screen.getByText(
          "Turning this off returns to the provider's own automatic compaction. Compaction can still happen.",
        ),
      )
      .toBeVisible();
    const customSwitch = screen.getByRole("switch", { name: "Custom threshold" });
    await customSwitch.click();

    // Slider handle appears; adjust with keyboard ArrowRight (+1% from 80% -> 81%).
    const slider = screen.getByRole("slider", { name: "Draft main compaction threshold" });
    (slider.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(slider).toHaveAttribute("aria-valuenow", "8100");

    // Drag the slider handle with pointer events to ~50% of the track width.
    const track = page.getByTestId("context-policy-draft-track").element() as HTMLElement;
    const rect = track.getBoundingClientRect();
    const midX = rect.left + rect.width * 0.5;
    slider
      .element()
      .dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: midX, pointerId: 1 }),
      );
    slider
      .element()
      .dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: midX, pointerId: 1 }),
      );
    slider
      .element()
      .dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: midX, pointerId: 1 }));
    await expect.element(slider).toHaveAttribute("aria-valuenow", "5000");

    // First Apply hits a definite refusal mentioning "background" even though no background field is mounted:
    // the error must still render at form level (never swallowed), and retry must use a fresh CommandId.
    await screen.getByRole("button", { name: "Apply", exact: true }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Background threshold rejected by server");
    expect(mockState.savedPolicies).toHaveLength(1);
    const firstCommandId = mockState.savedPolicies[0]!.commandId;
    expect(mockState.savedPolicies[0]!.contextPolicy).toEqual({
      mode: "threshold",
      at: { unit: "windowShare", basisPoints: 5_000 },
    });

    // Second Apply after definite refusal MUST generate a fresh CommandId; it fails with unknown transport outcome.
    await screen.getByRole("button", { name: "Apply", exact: true }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Connection interrupted while saving");
    expect(mockState.savedPolicies).toHaveLength(2);
    const secondCommandId = mockState.savedPolicies[1]!.commandId;
    expect(secondCommandId).not.toBe(firstCommandId);

    // Third Apply after unknown transport outcome MUST reuse secondCommandId, and saved summary stays
    // at streamed state until projection updates.
    await screen.getByRole("button", { name: "Apply", exact: true }).click();
    expect(mockState.savedPolicies).toHaveLength(3);
    expect(mockState.savedPolicies[2]!.commandId).toBe(secondCommandId);
    await expect
      .element(screen.getByRole("button", { name: "Edit policy", exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Provider defaults").first()).toBeVisible();
  });

  it("shows honest Saved, not applied on unsupported provider with quick bypass and hides edit controls for read-only/linked viewers", async () => {
    const parkedPanel = makeContextPolicyPanel({
      capability: { mode: "none", thresholds: 0, canDisableRoutine: false },
      driver: "claudeAgent",
      maxTokens: 200_000,
      observedThreshold: 170_000,
      projectDefault: { mode: "off" },
      effectiveContextPolicy: {
        key: { source: "project", projectId: ProjectId.make("proj-1"), revision: "rev-proj-1" },
        policy: { mode: "off" },
      },
    });
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };

    // Read-only viewer: sees honest status and parked reason, NO Edit or bypass buttons.
    setupToolsAndContext({ panel: parkedPanel, canEditContextPolicy: false });
    await using screen = await render(directPanelElement(ref, 300));
    await expect.element(screen.getByText("Saved, not applied", { exact: true })).toBeVisible();
    await expect
      .element(
        screen.getByText("This provider or model version cannot turn automatic compaction off."),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit policy" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Use provider defaults" }))
      .not.toBeInTheDocument();

    // Writable viewer on unsupported provider with inherited project default: sees direct bypass button.
    mockState.canEditContextPolicy = true;
    await screen.rerender(directPanelElement(ref, 300));
    const bypassBtn = screen.getByRole("button", { name: "Use provider defaults", exact: true });
    await bypassBtn.click();
    expect(mockState.savedPolicies).toHaveLength(1);
    expect(mockState.savedPolicies[0]!.contextPolicy).toEqual({ mode: "providerDefaults" });

    // Linked preview never enables direct context-policy actions and shows unknown status when unbound.
    const linkedPanel = makeContextPolicyPanel({
      linked: true,
      threadContextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_500 } },
      threadContextPolicyRevision: CommandId.make("cmd-linked"),
      effectiveContextPolicy: {
        key: { source: "thread", revision: CommandId.make("cmd-linked") },
        policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_500 } },
      },
    });
    setupToolsAndContext({ panel: linkedPanel, canEditContextPolicy: true });
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ height: 700, width: 320 }}>
          <LinkedAgentPanel
            target={{
              viaEnvironmentId: EnvironmentId.make("local"),
              environmentId: ENV_ID,
              threadId: THREAD_A,
              label: "Linked Box",
              title: "Linked",
            }}
          />
        </div>
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("Saved · Status unknown", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit policy" }))
      .not.toBeInTheDocument();
    expect(mockState.contextPolicyEnabledChecks).toEqual([]);
  });

  it("saves explicit providerDefaults bypass when toggling Custom threshold off without a project default, keeping null on explicit reset", async () => {
    const cmdId = CommandId.make("cmd-custom-1");
    const cap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "session",
      applies: "nextSession",
      limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
    };
    const panel = makeContextPolicyPanel({
      capability: cap,
      maxTokens: 200_000,
      usedTokens: 60_000,
      threadContextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
      threadContextPolicyRevision: cmdId,
      effectiveContextPolicy: {
        key: { source: "thread", revision: cmdId },
        policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
      },
    });
    setupToolsAndContext({ panel, canEditContextPolicy: true });
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    await using screen = await render(directPanelElement(ref, 320));

    await screen.getByRole("button", { name: "Edit policy", exact: true }).click();
    await screen.getByRole("switch", { name: "Custom threshold" }).click();
    await screen.getByRole("button", { name: "Apply", exact: true }).click();
    expect(mockState.savedPolicies).toHaveLength(1);
    expect(mockState.savedPolicies[0]!.contextPolicy).toEqual({ mode: "providerDefaults" });

    // Explicit Reset to defaults still saves null (inheritance).
    await screen.getByRole("button", { name: "Edit policy", exact: true }).click();
    await screen.getByRole("button", { name: "Reset to defaults", exact: true }).click();
    expect(mockState.savedPolicies).toHaveLength(2);
    expect(mockState.savedPolicies[1]!.contextPolicy).toBeNull();

    // When a project default is added later, a thread that saved providerDefaults stays bypassed.
    const afterProjectDefault = makeContextPolicyPanel({
      capability: cap,
      maxTokens: 200_000,
      usedTokens: 60_000,
      projectDefault: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_000 } },
      threadContextPolicy: { mode: "providerDefaults" },
      threadContextPolicyRevision: CommandId.make("cmd-bypass-1"),
      effectiveContextPolicy: {
        key: { source: "thread", revision: CommandId.make("cmd-bypass-1") },
        policy: { mode: "providerDefaults" },
      },
    });
    mockState.panel = afterProjectDefault;
    await screen.rerender(directPanelElement(ref, 320));
    await expect.element(screen.getByText("Thread bypasses project default")).toBeVisible();
    await expect.element(screen.getByText("Provider defaults").first()).toBeVisible();
  });

  it("renders per-kind marker provenance beside the meter and keeps nearly coincident draft handles hit-testable in separate lanes", async () => {
    const cmdId = CommandId.make("cmd-two-1");
    const panel = makeContextPolicyPanel({
      capability: {
        mode: "native",
        thresholds: 2,
        canDisableRoutine: true,
        scope: "request",
        applies: "nextRequest",
        nativeMayCompactEarlier: true,
        limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
      },
      maxTokens: 200_000,
      usedTokens: 60_000,
      observedThreshold: 100_200,
      threadContextPolicy: {
        mode: "threshold",
        at: { unit: "tokens", value: 100_500 },
        backgroundAt: { unit: "tokens", value: 100_000 },
      },
      threadContextPolicyRevision: cmdId,
      effectiveContextPolicy: {
        key: { source: "thread", revision: cmdId },
        policy: {
          mode: "threshold",
          at: { unit: "tokens", value: 100_500 },
          backgroundAt: { unit: "tokens", value: 100_000 },
        },
      },
      binding: {
        key: { source: "thread", revision: cmdId },
        basis: {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          windowTokens: 200_000,
        },
        attachment: {
          providerThreadId: ProviderThreadId.make("pt-1"),
          providerSessionId: ProviderSessionId.make("sess-1"),
          nativeThreadId: "native-1",
          generation: "g-1",
        },
        result: {
          status: "applied",
          target: { mode: "threshold", atTokens: 100_500, backgroundAtTokens: 100_000 },
        },
      },
    });
    setupToolsAndContext({ panel, canEditContextPolicy: true });
    const ref: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_A };
    await using screen = await render(directPanelElement(ref, 320));

    // All three distinct marker counts remain visibly labeled and screen-reader accessible at the meter.
    await expect
      .element(screen.getByText("Applied background compaction threshold (100,000 tokens)"))
      .toBeVisible();
    await expect
      .element(screen.getByText("Provider auto-compaction estimate (~100,200 tokens)"))
      .toBeVisible();
    await expect
      .element(screen.getByText("Applied compaction threshold (100,500 tokens)"))
      .toBeVisible();

    // Open editor: background (100,000) and main (100,500) handles are 0.25% apart on X,
    // yet must occupy separate non-overlapping hit targets so both are directly clickable.
    await screen.getByRole("button", { name: "Edit policy", exact: true }).click();
    const bgSlider = screen
      .getByRole("slider", { name: "Draft background compaction threshold" })
      .element() as HTMLButtonElement;
    const mainSlider = screen
      .getByRole("slider", { name: "Draft main compaction threshold" })
      .element() as HTMLButtonElement;

    page.getByTestId("context-policy-draft-track").element().scrollIntoView({ block: "center" });
    const bgRect = bgSlider.getBoundingClientRect();
    const mainRect = mainSlider.getBoundingClientRect();
    expect(bgRect.bottom).toBeLessThanOrEqual(mainRect.top);
    const bgHit = document.elementFromPoint(
      bgRect.left + bgRect.width / 2,
      bgRect.top + bgRect.height / 2,
    );
    const mainHit = document.elementFromPoint(
      mainRect.left + mainRect.width / 2,
      mainRect.top + mainRect.height / 2,
    );
    expect(bgHit).toBe(bgSlider);
    expect(mainHit).toBe(mainSlider);

    // Keyboard adjustment works independently on both handles.
    bgSlider.focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect
      .element(screen.getByRole("slider", { name: "Draft background compaction threshold" }))
      .toHaveAttribute("aria-valuenow", "98000");
    mainSlider.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(screen.getByRole("slider", { name: "Draft main compaction threshold" }))
      .toHaveAttribute("aria-valuenow", "102500");
  });
});
