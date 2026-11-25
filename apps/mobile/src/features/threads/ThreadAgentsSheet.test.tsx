import {
  initialThreadTasksState,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
  type ThreadTaskGeneration,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    subagents: [] as Array<OrchestrationV2Subagent>,
    targetedCalls: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly targets: ReadonlyArray<{ readonly kind: string; readonly taskId?: string }>;
    } | null>,
    legendListWindowSize: 20,
    onViewableItemsChanged: null as
      | ((info: {
          readonly viewableItems: ReadonlyArray<{ readonly item: OrchestrationV2Subagent }>;
        }) => void)
      | null,
    tasksState: null as ThreadTasksState | null,
  },
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => children,
  ScrollView: ({ children }: { children?: ReactNode }) => children,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>(props: {
    readonly data: ReadonlyArray<T>;
    readonly keyExtractor: (item: T, index: number) => string;
    readonly renderItem: (input: { item: T; index: number }) => ReactNode;
    readonly ListEmptyComponent?: ReactNode;
    readonly onViewableItemsChanged?: (info: {
      readonly viewableItems: ReadonlyArray<{ readonly item: T }>;
    }) => void;
  }) => {
    mocks.onViewableItemsChanged =
      (props.onViewableItemsChanged as typeof mocks.onViewableItemsChanged) ?? null;
    const windowed = props.data.slice(0, mocks.legendListWindowSize);
    return (
      <div
        data-testid="agents-legend-list"
        data-total={props.data.length}
        data-mounted={windowed.length}
      >
        {props.data.length === 0
          ? props.ListEmptyComponent
          : windowed.map((item, index) => (
              <div key={props.keyExtractor(item, index)}>{props.renderItem({ item, index })}</div>
            ))}
      </div>
    );
  },
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    subagents: mocks.subagents,
    liveCount: mocks.subagents.length,
  }),
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: ({ accessibilityLabel }: { accessibilityLabel: string }) => (
    <button aria-label={accessibilityLabel}>{accessibilityLabel}</button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { turnSubagentsAtom: () => ({}) },
  threadEnvironment: { interruptTurn: { key: "interruptTurn" } },
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { stopWorkflow: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { threadTasksV1: true, threadTaskActionsV1: true } },
    providers: [],
  }),
}));
vi.mock("../../state/linkedThread", () => ({
  useLinkedThreadReach: () => ({ ownConnection: true, isLinked: false }),
}));
vi.mock("../../state/threadTasks", () => ({
  useTargetedThreadTasks: (target: (typeof mocks.targetedCalls)[number]) => {
    mocks.targetedCalls.push(target);
    const state = mocks.tasksState ?? initialThreadTasksState;
    return { state, view: selectThreadTasks(state) };
  },
  useThreadTaskActionPermission: () => true,
  useThreadTaskActionPending: () => false,
  useApplyThreadTaskAction: () => vi.fn(),
  useResolveThreadTaskReceiptOutcome: () => vi.fn(async () => ({ kind: "none" as const })),
}));
vi.mock("./SubagentRow", () => ({
  SubagentRow: ({ subagent }: { subagent: OrchestrationV2Subagent }) => (
    <span data-testid="agent-row">{subagent.title}</span>
  ),
}));
vi.mock("./ThreadWorkflowGroup", () => ({ ThreadWorkflowGroup: () => null }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => () => false }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThreadRead: () => () => {} }));

import { ThreadAgentsSheet } from "./ThreadAgentsSheet";

let root: Root;
let container: HTMLDivElement;

function makeSubagent(index: number): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-10-22T00:00:00.000Z");
  return {
    id: NodeId.make(`agent-${String(index).padStart(2, "0")}`),
    threadId: ThreadId.make("thread"),
    parentNodeId: NodeId.make("parent"),
    childThreadId: null,
    providerInstanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    origin: "provider_native",
    createdBy: "agent",
    runId: RunId.make("run-1"),
    providerThreadId: null,
    title: `Agent ${index}`,
    prompt: `Agent ${index}`,
    model: null,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: `native-${index}`,
      strength: "strong",
    },
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.subagents = Array.from({ length: 40 }, (_, i) => makeSubagent(i));
  mocks.targetedCalls.length = 0;
  mocks.legendListWindowSize = 20;
  mocks.onViewableItemsChanged = null;
});

afterEach(() => {
  act(() => root.unmount());
});

describe("ThreadAgentsSheet windowing and batched Tasks subscriptions", () => {
  it("windows 40 active agents via LegendList and batches visible retained locators into at most 1 request of <=16 targets", () => {
    const provenGenerations = new Map<NodeId, ThreadTaskGeneration>(
      mocks.subagents.map((subagent, i) => [
        subagent.id,
        i.toString(16).padStart(64, "0") as ThreadTaskGeneration,
      ]),
    );
    const Sheet = ThreadAgentsSheet as unknown as (props: {
      route: { params: { environmentId: EnvironmentId; threadId: ThreadId } };
      provenGenerations?: ReadonlyMap<NodeId, ThreadTaskGeneration>;
    }) => ReactNode;

    act(() =>
      root.render(
        <Sheet
          route={{
            params: {
              environmentId: EnvironmentId.make("env-local"),
              threadId: ThreadId.make("thread"),
            },
          }}
          provenGenerations={provenGenerations}
        />,
      ),
    );

    // Windowed to 20 mounted rows out of 40.
    const list = container.querySelector('[data-testid="agents-legend-list"]');
    expect(list?.getAttribute("data-total")).toBe("40");
    expect(list?.getAttribute("data-mounted")).toBe("20");
    expect(container.querySelectorAll('[data-testid="agent-row"]').length).toBe(20);

    // Exactly 1 batched non-null targeted subscription (not 20 or 40 per-agent RPCs), capped at 16 locators.
    const activeCalls = mocks.targetedCalls.filter((call) => call !== null);
    expect(activeCalls).toHaveLength(1);
    expect(activeCalls[0]!.targets.length).toBe(16);

    // Scrolling updates the single batched request to the new visible window (still <=16 targets).
    mocks.targetedCalls.length = 0;
    act(() =>
      mocks.onViewableItemsChanged?.({
        viewableItems: mocks.subagents.slice(25, 35).map((item) => ({ item })),
      }),
    );
    const updatedCalls = mocks.targetedCalls.filter((call) => call !== null);
    expect(updatedCalls).toHaveLength(1);
    expect(updatedCalls[0]!.targets.length).toBe(10);
    expect(
      updatedCalls[0]!.targets.every(
        (t) => t.taskId?.startsWith("agent-2") || t.taskId?.startsWith("agent-3"),
      ),
    ).toBe(true);
  });
});
