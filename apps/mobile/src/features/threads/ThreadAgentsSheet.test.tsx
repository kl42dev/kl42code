import {
  initialThreadTasksState,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  ThreadRoster,
  ThreadRosterAccess,
  ThreadRosterLink,
} from "@t3tools/client-runtime/state/thread-roster";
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
    roster: {} as Partial<ThreadRoster>,
    access: "unsupported" as ThreadRosterAccess,
    edits: [] as Array<unknown>,
    editResult: null as (() => Promise<boolean>) | null,
    openedLinked: [] as Array<unknown>,
    replaced: [] as Array<unknown>,
    shells: [] as Array<EnvironmentThreadShell>,
    targetedCalls: [] as Array<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly targets: ReadonlyArray<{ readonly kind: string; readonly taskId?: string }>;
    } | null>,
    legendListWindowSize: 20,
    onViewableItemsChanged: null as
      | ((info: {
          readonly viewableItems: ReadonlyArray<{ readonly item: ThreadAgentsRow }>;
        }) => void)
      | null,
    tasksState: null as ThreadTasksState | null,
  },
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => children,
  ScrollView: ({ children }: { children?: ReactNode }) => children,
  Pressable: (props: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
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
  StackActions: {
    replace: (name: string, params: unknown) => mocks.replaced.push({ name, params }),
  },
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("react-native-keyboard-controller", () => ({ useKeyboardState: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/threadRoster", () => ({
  useThreadRoster: () => ({
    subagents: mocks.subagents,
    links: [],
    hiddenLinks: [],
    launchedFrom: null,
    note: null,
    activeSubagentCount: mocks.subagents.length,
    activeLinkCount: 0,
    ...mocks.roster,
  }),
  useThreadRosterAccess: () => mocks.access,
  useEditThreadRoster: () => ({
    edit: async (change: unknown) => {
      mocks.edits.push(change);
      return mocks.editResult ? await mocks.editResult() : true;
    },
    pending: false,
  }),
}));
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: () => new Map([["env-remote", "Build box"]]),
}));
vi.mock("../../state/queries", () => ({ useThreadSearch: () => ({ matches: [] }) }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    accessibilityLabel: string;
    actions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <fieldset aria-label={props.accessibilityLabel}>
      {props.actions.map((action) => (
        <button
          key={action.id}
          onClick={() => props.onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </fieldset>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: { label: string; description?: string; onPress: () => void }) => (
    <button onClick={props.onPress}>
      {props.label} ({props.description})
    </button>
  ),
}));
vi.mock("../skills/SkillsBanners", () => ({ SkillsDiscardConfirmBanner: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => children,
  AppTextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.target.value)}
    />
  ),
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
  useProjects: () => [],
  useVisibleThreadShells: () => mocks.shells,
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { threadTasksV1: true, threadTaskActionsV1: true } },
    providers: [],
  }),
}));
vi.mock("../../state/linkedThread", () => ({
  useLinkedThreadReach: () => ({
    ownConnection: () => undefined,
    isLinked: (id: string) => id === "env-remote",
    labelOf: (id: string) => (id === "env-remote" ? "Build box" : undefined),
  }),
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
vi.mock("./useOpenLinkedThread", () => ({
  useOpenLinkedThreadRead:
    () =>
    (...call: ReadonlyArray<unknown>) =>
      mocks.openedLinked.push(call),
}));

import { ThreadAgentsSheet } from "./ThreadAgentsSheet";
import type { ThreadAgentsRow } from "./threadAgentsRows";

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

function renderSheet(provenGenerations?: ReadonlyMap<NodeId, ThreadTaskGeneration>) {
  const Sheet = ThreadAgentsSheet as unknown as (props: {
    route: { params: { environmentId: EnvironmentId; threadId: ThreadId } };
    provenGenerations?: ReadonlyMap<NodeId, ThreadTaskGeneration>;
  }) => ReactNode;
  act(() =>
    root.render(
      <Sheet
        route={{ params: { environmentId: localEnvironmentId, threadId: ThreadId.make("thread") } }}
        {...(provenGenerations === undefined ? {} : { provenGenerations })}
      />,
    ),
  );
}

const localEnvironmentId = EnvironmentId.make("env-local");
const remoteEnvironmentId = EnvironmentId.make("env-remote");

function rosterLink(id: string, overrides: Partial<ThreadRosterLink> = {}): ThreadRosterLink {
  return {
    id: `link-${id}`,
    kind: "launched",
    target: { environmentId: localEnvironmentId, threadId: ThreadId.make(id), isLocal: true },
    title: id,
    status: null,
    active: false,
    note: null,
    ...overrides,
  };
}

function button(name: string, within: ParentNode = container): HTMLButtonElement {
  const found = [...within.querySelectorAll("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
  );
  if (!found) throw new Error(`No button "${name}" in: ${container.textContent}`);
  return found;
}

const press = (element: HTMLElement) => act(async () => element.click());

function type(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.subagents = Array.from({ length: 40 }, (_, i) => makeSubagent(i));
  mocks.roster = {};
  mocks.access = "unsupported";
  mocks.edits.length = 0;
  mocks.editResult = null;
  mocks.openedLinked.length = 0;
  mocks.replaced.length = 0;
  mocks.shells = [];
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
    renderSheet(provenGenerations);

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
        viewableItems: mocks.subagents.slice(25, 35).map((subagent) => ({
          item: { kind: "subagent", key: subagent.id, subagent },
        })),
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

describe("ThreadAgentsSheet roster", () => {
  it("lists working agents first, and opens linked threads here or through their link", async () => {
    mocks.subagents = [
      { ...makeSubagent(0), status: "running" },
      { ...makeSubagent(1), status: "completed" },
      { ...makeSubagent(2), status: "completed" },
    ];
    mocks.roster = {
      launchedFrom: {
        title: "Planner",
        target: {
          environmentId: localEnvironmentId,
          threadId: ThreadId.make("planner"),
          isLocal: true,
        },
      },
      links: [
        rosterLink("api", { status: "running", active: true, note: "Owns the API" }),
        rosterLink("remote", {
          target: {
            environmentId: remoteEnvironmentId,
            threadId: ThreadId.make("remote"),
            isLocal: false,
          },
        }),
      ],
    };
    renderSheet();

    expect(
      [...container.querySelectorAll('[data-testid="agent-row"]')].map((row) => row.textContent),
    ).toEqual(["Agent 0", "Agent 2", "Agent 1"]);
    expect(container.textContent).toContain("Owns the API");
    // Nothing here can change the roster on a server without links, or for a read-only profile.
    expect(container.querySelector("fieldset")).toBeNull();
    expect(container.textContent).not.toContain("Link thread…");
    expect(container.textContent).not.toContain("Add note…");

    await press(button("Started by Planner"));
    expect(mocks.replaced).toEqual([
      { name: "Thread", params: { environmentId: "env-local", threadId: "planner" } },
    ]);
    const remote = [...container.querySelectorAll("button")].find((row) =>
      row.textContent?.includes("Build box"),
    )!;
    await press(remote);
    expect(mocks.openedLinked[0]).toMatchObject([
      { environmentId: "env-remote", threadId: "remote" },
      { viaEnvironmentId: "env-local", label: "Build box" },
      "remote",
      { replace: true },
    ]);
  });

  it("hides, unlinks, and shows hidden links again", async () => {
    mocks.subagents = [];
    mocks.access = "editable";
    mocks.roster = { links: [rosterLink("shown")], hiddenLinks: [rosterLink("tucked")] };
    renderSheet();

    const actions = (title: string) =>
      container.querySelector(`fieldset[aria-label="Link actions for ${title}"]`);
    expect(actions("tucked")).toBeNull();
    await press(button("Hide", actions("shown")!));
    await press(button("Unlink", actions("shown")!));
    await press(button("Hidden links (1)"));
    await press(button("Unhide", actions("tucked")!));

    expect(mocks.edits).toEqual([
      { type: "thread.link.hide", linkId: "link-shown" },
      { type: "thread.link.remove", linkId: "link-shown" },
      { type: "thread.link.unhide", linkId: "link-tucked" },
    ]);
  });

  it("edits and clears the note, and only shows it to a read-only profile", async () => {
    mocks.subagents = [];
    mocks.access = "editable";
    const now = DateTime.makeUnsafe("2026-10-22T00:00:00.000Z");
    mocks.roster = { note: { text: "Ship Monday", updatedBy: "user", updatedAt: now } };
    renderSheet();

    await press(button("Thread note: Ship Monday"));
    type("Thread note", "Ship Friday");
    await press(button("Save"));
    await press(button("Thread note: Ship Monday"));
    await press(button("Clear note"));
    expect(mocks.edits).toEqual([
      { type: "thread.note.set", text: "Ship Friday" },
      { type: "thread.note.set", text: null },
    ]);

    mocks.access = "read-only";
    renderSheet();
    await press(button("Thread note: Ship Monday"));
    expect(container.querySelector('section[aria-label="Thread note"]')?.textContent).toContain(
      "Ship Monday",
    );
    expect(container.querySelector("input")).toBeNull();
    expect(() => button("Save")).toThrow();
  });

  it("links a thread of a linked environment with a note", async () => {
    mocks.subagents = [];
    mocks.access = "editable";
    mocks.shells = [
      {
        id: ThreadId.make("release"),
        environmentId: remoteEnvironmentId,
        projectId: "project",
        title: "Release",
        archivedAt: null,
        updatedAt: "2026-10-22T00:00:00.000Z",
        lineage: { relationshipToParent: "root" },
      } as unknown as EnvironmentThreadShell,
    ];
    renderSheet();
    expect(container.textContent).toContain("No agents or linked threads yet.");

    await press(button("Link thread…"));
    await press(button("Release (Build box)"));
    type("Note (optional)", "Waits for us");
    await press(button("Link Release"));

    expect(mocks.edits).toEqual([
      {
        type: "thread.link.record",
        kind: "coordinated",
        targetThreadId: "release",
        targetTitle: "Release",
        targetEnvironmentId: "env-remote",
        note: "Waits for us",
      },
    ]);
  });

  it("does not link a picked thread that left the list before the press", async () => {
    mocks.subagents = [];
    mocks.access = "editable";
    const shells = [
      {
        id: ThreadId.make("release"),
        environmentId: localEnvironmentId,
        projectId: "project",
        title: "Release",
        archivedAt: null,
        updatedAt: "2026-10-22T00:00:00.000Z",
        lineage: { relationshipToParent: "root" },
      } as unknown as EnvironmentThreadShell,
    ];
    mocks.shells = shells;
    renderSheet();
    await press(button("Link thread…"));
    await press(button("Release ()"));
    expect(button("Link Release").disabled).toBe(false);

    mocks.shells = [];
    renderSheet();
    expect(button("Choose a thread").disabled).toBe(true);
    await press(button("Choose a thread"));
    expect(mocks.edits).toEqual([]);
  });

  it("closes the link picker for good when edit access is lost while it is open", async () => {
    mocks.subagents = [];
    mocks.access = "editable";
    const picker = () => container.querySelector('section[aria-label="Link thread"]');
    renderSheet();
    await press(button("Link thread…"));
    expect(picker()).not.toBeNull();
    mocks.access = "read-only";
    renderSheet();
    expect(picker()).toBeNull();
    mocks.access = "editable";
    renderSheet();
    expect(picker()).toBeNull();
  });

  it("a late link save after access loss does not close a replacement sheet", async () => {
    const cases = [
      {
        reopen: "Link thread…",
        sheet: () => container.querySelector('section[aria-label="Link thread"]'),
      },
      {
        reopen: "Add note…",
        sheet: () => container.querySelector('section[aria-label="Thread note"]'),
      },
    ];
    for (const replacement of cases) {
      mocks.subagents = [];
      mocks.access = "editable";
      mocks.edits.length = 0;
      mocks.shells = [
        {
          id: ThreadId.make("release"),
          environmentId: localEnvironmentId,
          projectId: "project",
          title: "Release",
          archivedAt: null,
          updatedAt: "2026-10-22T00:00:00.000Z",
          lineage: { relationshipToParent: "root" },
        } as unknown as EnvironmentThreadShell,
      ];
      let resolveSave!: (saved: boolean) => void;
      mocks.editResult = () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        });

      renderSheet();
      await press(button("Link thread…"));
      await press(button("Release ()"));
      await press(button("Link Release"));

      mocks.access = "read-only";
      renderSheet();
      expect(container.querySelector('section[aria-label="Link thread"]')).toBeNull();

      mocks.access = "editable";
      renderSheet();
      await press(button(replacement.reopen));
      expect(replacement.sheet()).not.toBeNull();

      await act(async () => {
        resolveSave(true);
      });
      expect(replacement.sheet()).not.toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });
});
