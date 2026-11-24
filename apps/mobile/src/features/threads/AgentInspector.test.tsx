import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import type { AgentPanel } from "@t3tools/client-runtime/state/threads";
import {
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsReadFixture,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  isAgentInspectorReadActive,
  resolveDirectFixtureState,
  type ResolvedThreadToolsTarget,
  type ThreadToolsDirectReadRequest,
} from "./agentTools.logic";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    directPanel: null as AgentPanel | null,
    directCollapsedSummary: undefined as ToolkitPolicySummary | undefined,
    directToolsTarget: null as ResolvedThreadToolsTarget | null,
    linkedPanel: null as AgentPanel | null,
    linkedSummary: undefined as ToolkitPolicySummary | undefined,
    directPortCalls: [] as Array<ThreadToolsDirectReadRequest>,
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: () => {} },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled ?? accessibilityState?.disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => (accessibilityRole === "header" ? <h2>{children}</h2> : <span>{children}</span>),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => false }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));
vi.mock("./agentPanel.logic", () => ({
  useMobileAgentPanel: (threadRef: { readonly threadId: ThreadId }) => ({
    panel: mocks.directPanel,
    compactTarget: null,
    environmentLabel: "Mac Studio",
    collapsedToolsSummary: mocks.directCollapsedSummary,
    toolsTarget: mocks.directToolsTarget ?? {
      kind: "direct",
      threadId: threadRef.threadId,
      isNativeChild: false,
    },
  }),
  useLinkedAgentPanel: () => ({
    panel: mocks.linkedPanel,
    toolkitPolicySummary: mocks.linkedSummary,
  }),
  useDirectThreadTools: (request: ThreadToolsDirectReadRequest) => {
    mocks.directPortCalls.push(request);
    return {
      state: request.expanded
        ? ({ status: "error", reason: "unavailable" } as const)
        : ({ status: "collapsed" } as const),
    };
  },
}));

import { AgentInspector, LinkedAgentInspector } from "./AgentInspector";

const samplePanel: AgentPanel = {
  session: {
    title: "Inspect tools",
    projectPath: "/repo",
    environment: "Mac Studio",
    instanceId: ProviderInstanceId.make("claudeAgent"),
    providerName: "Claude Code",
    account: { kind: "unknown" },
    limits: undefined,
    status: { kind: "known", value: "active" },
    backgroundWork: { kind: "known", value: 0 },
    model: { kind: "known", value: "claude-sonnet" },
    options: [],
    nativeSessionId: { kind: "unknown" },
    selection: null,
  },
  context: {
    window: { kind: "unknown" },
    autoCompactThreshold: null,
    lastCompaction: { kind: "unknown" },
    manualCompaction: false,
  },
  stats: {
    totals: {
      tokens: [],
      cost: { kind: "unknown" },
    },
    lastTurn: {
      tokens: [],
      usageStatus: undefined,
      cost: { kind: "unknown" },
      duration: { kind: "unknown" },
      toolUses: { kind: "unknown" },
    },
  },
};

function setupMocks() {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.directPanel = samplePanel;
  mocks.directCollapsedSummary = undefined;
  mocks.directToolsTarget = null;
  mocks.linkedPanel = samplePanel;
  mocks.linkedSummary = undefined;
  mocks.directPortCalls = [];

  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    container,
    render(element: ReactNode) {
      act(() => root.render(element));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

type DirectFixture = Extract<ThreadToolsReadFixture, { readonly target: "direct" }>;

function makeFixturePort(initialFixture: DirectFixture, onRefresh = vi.fn()) {
  let fixture = initialFixture;
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const port = (request: ThreadToolsDirectReadRequest) => {
    calls.push(request);
    return {
      state: resolveDirectFixtureState(fixture, request.expanded),
      refresh: onRefresh,
    };
  };
  return {
    port,
    calls,
    onRefresh,
    setFixture(next: DirectFixture) {
      fixture = next;
    },
  };
}

it("mounts collapsed Tools at the bottom of AgentInspector, reads only on expand, and drops owner data on downgrade or inactive layout", () => {
  using screen = setupMocks();
  const threadRef = {
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
  };
  const { port, calls, setFixture } = makeFixturePort(threadToolsReadFixtures.ownerWarm);

  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );

  // Starts collapsed below Session, Context, Stats and does not expand the direct port.
  const headings = [...screen.container.querySelectorAll("h2")].map((node) => node.textContent);
  expect(headings).toEqual(["Session", "Context", "Stats"]);
  expect(calls.at(-1)).toEqual({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded: false,
  });
  expect(screen.container.textContent).not.toContain("@scope/name:connector");

  // Expanding Tools triggers an expanded read for this exact target.
  const disclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  act(() => disclosure!.click());
  expect(calls.at(-1)).toEqual({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded: true,
  });
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Marking the layout inactive (e.g., folded sheet closing as column opens) immediately disables reads.
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active={false}
      directToolsPort={port}
    />,
  );
  expect(calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).not.toContain("@scope/name:connector");

  // Re-activating restores expanded view, then a grant downgrade in the shared query drops owner payload immediately.
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
      directToolsPort={port}
    />,
  );
  expect(screen.container.textContent).toContain("@scope/name:connector");

  setFixture(threadToolsReadFixtures.withoutReadScope);
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
      directToolsPort={port}
    />,
  );
  expect(screen.container.textContent).toContain("This session cannot read thread tools.");
  expect(screen.container.textContent).not.toContain("@scope/name:connector");
});

it("shows passive SSE summary in LinkedAgentInspector with zero direct RPC calls even when expanded", () => {
  using screen = setupMocks();
  const target = {
    viaEnvironmentId: EnvironmentId.make("via-env"),
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
    label: "Mac Studio",
    title: "Remote work",
  };
  mocks.linkedSummary = threadToolsReadFixtures.linked.state.summary;

  screen.render(<LinkedAgentInspector target={target} />);

  // Collapsed header can show known off count without calling any direct read port.
  expect(mocks.directPortCalls).toEqual([]);
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");

  act(() => disclosure!.click());
  expect(mocks.directPortCalls).toEqual([]);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain(
    "Connect to Mac Studio to inspect full thread tools.",
  );

  // Older peer with absent summary shows unknown and never fabricates a Default badge.
  mocks.linkedSummary = undefined;
  screen.render(<LinkedAgentInspector target={target} />);
  expect(screen.container.textContent).toContain("Toolkit status is unknown on this linked view.");
  expect(screen.container.textContent).not.toContain("Default");
  expect(mocks.directPortCalls).toEqual([]);
});

it("keeps folded sheet presentation mounted during dismissal while releasing an in-flight read and ignoring late completion", () => {
  using screen = setupMocks();
  const threadRef = {
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
  };
  let inFlightState: import("@t3tools/client-runtime/state/thread-tools-fixtures").ThreadToolsReadState =
    { status: "loading" };
  let activeReadGeneration = 0;
  let released = false;
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const deferredPort = (request: ThreadToolsDirectReadRequest) => {
    calls.push(request);
    if (!request.expanded) {
      if (activeReadGeneration > 0) released = true;
      return { state: { status: "collapsed" as const } };
    }
    if (activeReadGeneration === 0) activeReadGeneration = 1;
    return { state: inFlightState };
  };
  const renderInFoldedSheet = (sheetOpen: boolean) => {
    const active = isAgentInspectorReadActive({
      inSheet: true,
      sheetOpen,
      columnSupported: false,
      auxiliaryPaneVisible: false,
    });
    screen.render(
      <AgentInspector
        threadRef={threadRef}
        projectPath="/repo"
        compactDisabled={false}
        onSendCommand={async () => null}
        active={active}
        directToolsPort={deferredPort}
      />,
    );
  };

  renderInFoldedSheet(true);
  const disclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  act(() => disclosure!.click());
  expect(calls.at(-1)?.expanded).toBe(true);
  expect(screen.container.textContent).toContain("Loading thread tools…");

  // Sheet close begins: AgentInspector stays mounted for the dismiss animation, but read releases immediately.
  renderInFoldedSheet(false);
  expect(released).toBe(true);
  expect(calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("Session");

  // Deferred read settles late while the dismissing sheet is still mounted: closing view ignores it.
  inFlightState = threadToolsReadFixtures.ownerWarm.state;
  renderInFoldedSheet(false);
  expect(screen.container.textContent).not.toContain("@scope/name:connector");
  expect(screen.container.textContent).not.toContain("Active T3 tool connection");
});

it("queries the owning thread for a provider-native child and shows unknown when attribution is unavailable", () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("tools-owner");
  const ownerThreadId = ThreadId.make("owner-thread-with-policy");
  const childThreadId = ThreadId.make("native-child-no-attachment");

  // Port returns unattached/default for child, and live connection + Browser Off for owner.
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const port = (request: ThreadToolsDirectReadRequest) => {
    calls.push(request);
    if (!request.expanded) return { state: { status: "collapsed" as const } };
    if (request.threadId === ownerThreadId) {
      return {
        state: {
          status: "ready" as const,
          snapshot: { ...threadToolsRevisionFixture.current.snapshot, threadId: ownerThreadId },
        },
      };
    }
    return {
      state: {
        status: "ready" as const,
        snapshot: { ...threadToolsReadFixtures.stopped.state.snapshot, threadId: childThreadId },
      },
    };
  };

  mocks.directToolsTarget = { kind: "direct", threadId: ownerThreadId, isNativeChild: true };
  mocks.directCollapsedSummary = threadToolsReadFixtures.linked.state.summary;
  screen.render(
    <AgentInspector
      threadRef={{ environmentId, threadId: childThreadId }}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );

  // Collapsed badge reflects the owning thread's restriction, with no read yet.
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");
  expect(calls.at(-1)).toEqual({ environmentId, threadId: ownerThreadId, expanded: false });

  // Expanding queries the owning thread (live attachment + Browser Off), never the unattached child.
  act(() => disclosure!.click());
  expect(calls.at(-1)).toEqual({ environmentId, threadId: ownerThreadId, expanded: true });
  expect(screen.container.textContent).toContain("Active T3 tool connection");
  expect(screen.container.textContent).toContain("Restricted work active");
  expect(screen.container.textContent).toContain(
    "Follows the owning thread's read-only tool gate.",
  );
  expect(screen.container.textContent).not.toContain("No active T3 tool connection");

  // When attribution is unavailable, zero expanded reads occur and an explicit unknown state renders.
  const callsBeforeOrphan = calls.length;
  mocks.directToolsTarget = { kind: "attribution_unavailable", isNativeChild: true };
  mocks.directCollapsedSummary = undefined;
  screen.render(
    <AgentInspector
      threadRef={{ environmentId, threadId: ThreadId.make("native-orphan") }}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );
  const orphanDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(orphanDisclosure).not.toBeNull();
  act(() => orphanDisclosure!.click());
  expect(calls.slice(callsBeforeOrphan).every((call) => call.expanded === false)).toBe(true);
  expect(screen.container.textContent).toContain("attribution is unavailable");
  expect(screen.container.textContent).not.toContain("No active T3 tool connection");
  expect(screen.container.textContent).not.toContain("Default");
});
