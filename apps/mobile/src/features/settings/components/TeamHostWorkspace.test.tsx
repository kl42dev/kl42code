import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
  type ThreadToolsTargetResolution,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { resolveThreadToolsTarget } from "@t3tools/client-runtime/state/thread-tools";
import {
  threadToolsReadFixtures,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadContextPolicy,
} from "@t3tools/contracts";
import type { AgentPanelConfig } from "@t3tools/client-runtime/state/threads";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: () => {} },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: ({
    children,
    testID,
    accessibilityLiveRegion,
  }: {
    children?: ReactNode;
    testID?: string;
    accessibilityLiveRegion?: string;
  }) => (
    <div
      data-testid={testID}
      aria-live={accessibilityLiveRegion === "polite" ? "polite" : undefined}
    >
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityRole,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
  }) => (
    <button
      type="button"
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled ?? accessibilityState?.disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  TextInput: ({
    value,
    onChangeText,
    editable = true,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    editable?: boolean;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../../components/ui/SegmentedControl", () => ({
  SegmentedControl: <Value extends string>({
    options,
    selected,
    onSelect,
  }: {
    options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
    selected: Value;
    onSelect: (value: Value) => void;
  }) => (
    <div role="radiogroup">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === selected}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    disabled,
    accessibilityLabel,
    onValueChange,
  }: {
    value: boolean;
    disabled?: boolean;
    accessibilityLabel?: string;
    onValueChange: (next: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    />
  ),
}));
vi.mock("../../../lib/uuid", () => ({
  uuidv4: () => "team-mobile-cmd-next",
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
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

import { TeamHostWorkspace } from "./TeamHostWorkspace";

const now = DateTime.makeUnsafe("2026-11-24T12:00:00.000Z");
const threadId = ThreadId.make("team-host-thread-1");
const projectId = ProjectId.make("team-host-project-1");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "claude-sonnet",
} as const;

const shellSnapshot: OrchestrationV2ShellSnapshot = {
  schemaVersion: 2,
  snapshotSequence: 4,
  projects: [],
  threads: [
    {
      id: threadId,
      projectId,
      title: "Team host task",
      providerInstanceId,
      modelSelection,
      runtimeMode: "auto",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: now,
      hasActionableProposedPlan: false,
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      pinnedAt: null,
      deletedAt: null,
      createdBy: "user",
      creationSource: "web",
    },
  ],
  archivedThreads: [],
};

const threadProjection: OrchestrationV2ThreadProjection = {
  thread: {
    id: threadId,
    projectId,
    title: "Team host task",
    providerInstanceId,
    modelSelection,
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    pinnedAt: null,
    deletedAt: null,
    createdBy: "user",
    creationSource: "web",
  },
  messages: [
    {
      id: MessageId.make("msg-1"),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text: "Ready on the team server.",
      streaming: false,
      createdBy: "agent",
      creationSource: "server",
      createdAt: now,
      updatedAt: now,
      attachments: [],
    },
  ],
  turnItems: [],
  visibleTurnItems: [],
  runs: [],
  attempts: [],
  providerThreads: [],
  providerSessions: [],
  providerTurns: [],
  runtimeRequests: [],
  plans: [],
  nodes: [],
  subagents: [],
  checkpoints: [],
  checkpointScopes: [],
  contextHandoffs: [],
  contextTransfers: [],
  updatedAt: now,
};

function makeWorkspace(input: {
  readonly role: "viewer" | "trusted-operator";
  readonly fixtureState: ThreadToolsReadState;
}) {
  const registry = AtomRegistry.make();
  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>(shellSnapshot),
  );
  const threadAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ThreadProjection | null>(threadProjection),
  );
  const collapsedAtom = Atom.make<ThreadToolsReadState>({ status: "collapsed" });
  const expandedCalls: Array<ThreadId> = [];
  const expandedAtoms = new Map<ThreadId, Atom.Atom<ThreadToolsReadState>>();

  const tools = (id: ThreadId, expanded: boolean): Atom.Atom<ThreadToolsReadState> => {
    if (!expanded) return collapsedAtom;
    let atom = expandedAtoms.get(id);
    if (atom === undefined) {
      atom = Atom.make(() => {
        expandedCalls.push(id);
        return input.fixtureState;
      });
      expandedAtoms.set(id, atom);
    }
    return atom;
  };

  const emptySummaryAtom = Atom.make<ToolkitPolicySummaryObservation>(
    EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  );
  const workspace: TeamHostWorkspaceView = {
    key: input.role === "viewer" ? 1 : 2,
    label: "Team Lab",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: input.role === "trusted-operator",
    shell: shellAtom,
    thread: () => threadAtom,
    tools,
    toolsTarget: (id: ThreadId) =>
      Atom.make<ThreadToolsTargetResolution>({ kind: "self", targetThreadId: id }),
    toolsSummary: () => emptySummaryAtom,
    send: input.role === "trusted-operator" ? async () => "sent" : null,
  };
  return { registry, workspace, expandedCalls };
}

function renderWorkspace(registry: AtomRegistry.AtomRegistry, workspace: TeamHostWorkspaceView) {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <TeamHostWorkspace workspace={workspace} close={() => {}} />
      </RegistryContext.Provider>,
    ),
  );
  return {
    container,
    rerender(nextWorkspace: TeamHostWorkspaceView) {
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <TeamHostWorkspace workspace={nextWorkspace} close={() => {}} />
          </RegistryContext.Provider>,
        ),
      );
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("mounts read-only Tools in a Team Host viewer thread with zero reads while closed, one on expand, and no provider block", () => {
  const { registry, workspace, expandedCalls } = makeWorkspace({
    role: "viewer",
    fixtureState: threadToolsReadFixtures.teamViewer.state,
  });
  using screen = renderWorkspace(registry, workspace);

  const threadButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Team host task"),
  );
  expect(threadButton).toBeDefined();
  act(() => threadButton!.click());

  expect(screen.container.textContent).toContain("Ready on the team server.");
  expect(screen.container.textContent).toContain("Viewer · Read only");
  // Tools is present and collapsed with zero reads while closed.
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  expect(expandedCalls).toEqual([]);

  // Expanding triggers one read and shows narrow T3 groups with no provider inventory or switch controls.
  act(() => disclosure!.click());
  expect(expandedCalls).toEqual([threadId]);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain("Read-only");
  expect(screen.container.textContent).not.toContain("Provider");
  expect(screen.container.textContent).not.toContain("@scope/name:connector");
  expect(screen.container.textContent).not.toContain("Server 2");
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();
});

it("mounts the same read-only Tools presentation for Team Host trusted-operator threads alongside reply", () => {
  const { registry, workspace, expandedCalls } = makeWorkspace({
    role: "trusted-operator",
    fixtureState: threadToolsReadFixtures.teamOperator.state,
  });
  using screen = renderWorkspace(registry, workspace);

  const threadButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Team host task"),
  );
  act(() => threadButton!.click());

  expect(screen.container.querySelector('input[aria-label="Message"]')).not.toBeNull();
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  expect(expandedCalls).toEqual([]);

  act(() => disclosure!.click());
  expect(expandedCalls).toEqual([threadId]);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain("Read-only");
  expect(screen.container.textContent).not.toContain("Provider");
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();
});

it("clears the collapsed Team Host badge when the shell publishes policy-summary removal before detail", () => {
  const browserOff = {
    version: 1 as const,
    revision: 2,
    off: ["browser" as const],
    unknownOffCount: 0,
    restrictedWork: "active" as const,
  };
  const registry = AtomRegistry.make();
  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>({
      ...shellSnapshot,
      snapshotSequence: 10,
      threads: [
        {
          ...shellSnapshot.threads[0]!,
          toolkitPolicySummary: browserOff,
        } as (typeof shellSnapshot.threads)[number],
      ],
    }),
  );
  const threadAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ThreadProjection | null>({
      ...threadProjection,
      thread: {
        ...threadProjection.thread,
        toolkitPolicySummary: browserOff,
      } as OrchestrationV2ThreadProjection["thread"],
    }),
  );
  const summaryAtom = Atom.make({
    summary: browserOff as typeof browserOff | undefined,
    present: true,
    source: "detail" as "detail" | "shell" | "none",
    hasObservedSummary: true,
    removalCount: 0,
    versionKey: "present:1:2:active:0:browser",
  });
  const collapsedAtom = Atom.make<ThreadToolsReadState>({ status: "collapsed" });
  const workspace: TeamHostWorkspaceView = {
    key: 1,
    label: "Team Lab",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: false,
    shell: shellAtom,
    thread: () => threadAtom,
    tools: () => collapsedAtom,
    toolsTarget: (id: ThreadId) =>
      Atom.make<ThreadToolsTargetResolution>({ kind: "self", targetThreadId: id }),
    toolsSummary: () => summaryAtom,
    send: null,
  };

  using screen = renderWorkspace(registry, workspace);
  const threadButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Team host task"),
  );
  act(() => threadButton!.click());

  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 1 off");

  // Shell removes toolkitPolicySummary at sequence 20 while detail still holds older Browser Off.
  act(() => {
    registry.set(
      shellAtom,
      AsyncResult.success<OrchestrationV2ShellSnapshot | null>({
        ...shellSnapshot,
        snapshotSequence: 20,
        threads: [shellSnapshot.threads[0]!],
      }),
    );
    registry.set(summaryAtom, {
      summary: undefined,
      present: false,
      source: "shell",
      hasObservedSummary: true,
      removalCount: 1,
      versionKey: "removed:1",
    });
  });

  const updatedDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(updatedDisclosure?.getAttribute("aria-label")).toBe("Tools");
});

it("blocks Team Host Tools reads when a provider-native grandchild has a missing intermediate ancestor and resolves complete archived lineage", () => {
  const registry = AtomRegistry.make();
  const baseShellThread = shellSnapshot.threads[0]!;
  const archivedOwnerId = ThreadId.make("team-host-archived-owner");
  const intermediateChildId = ThreadId.make("team-host-native-child");
  const resolvedGrandChildId = ThreadId.make("team-host-native-grandchild-resolved");
  const missingIntermediateId = ThreadId.make("team-host-missing-native-parent");
  const strandedGrandChildId = ThreadId.make("team-host-native-grandchild-stranded");

  const archivedOwnerShell = {
    ...baseShellThread,
    id: archivedOwnerId,
    title: "Archived owner",
    archivedAt: now,
    lineage: { rootThreadId: archivedOwnerId, parentThreadId: null, relationshipToParent: null },
  };
  const intermediateChildShell = {
    ...baseShellThread,
    id: intermediateChildId,
    title: "Intermediate native child",
    creationSource: "provider" as const,
    lineage: {
      rootThreadId: archivedOwnerId,
      parentThreadId: archivedOwnerId,
      relationshipToParent: "subagent" as const,
    },
  };
  const resolvedGrandChildShell = {
    ...baseShellThread,
    id: resolvedGrandChildId,
    title: "Resolved native grandchild",
    creationSource: "provider" as const,
    lineage: {
      rootThreadId: archivedOwnerId,
      parentThreadId: intermediateChildId,
      relationshipToParent: "subagent" as const,
    },
  };
  const strandedGrandChildShell = {
    ...baseShellThread,
    id: strandedGrandChildId,
    title: "Stranded native grandchild",
    creationSource: "provider" as const,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: missingIntermediateId,
      relationshipToParent: "subagent" as const,
    },
  };

  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>({
      ...shellSnapshot,
      threads: [
        baseShellThread,
        intermediateChildShell,
        resolvedGrandChildShell,
        strandedGrandChildShell,
      ],
      archivedThreads: [archivedOwnerShell],
    }),
  );
  const threadProjections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
    [
      strandedGrandChildId,
      {
        ...threadProjection,
        thread: {
          ...threadProjection.thread,
          id: strandedGrandChildId,
          title: strandedGrandChildShell.title,
          creationSource: "provider",
          lineage: strandedGrandChildShell.lineage,
        },
      },
    ],
    [
      resolvedGrandChildId,
      {
        ...threadProjection,
        thread: {
          ...threadProjection.thread,
          id: resolvedGrandChildId,
          title: resolvedGrandChildShell.title,
          creationSource: "provider",
          lineage: resolvedGrandChildShell.lineage,
        },
      },
    ],
  ]);
  const threadAtoms = new Map<
    ThreadId,
    Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null>>
  >();
  const collapsedAtom = Atom.make<ThreadToolsReadState>({ status: "collapsed" });
  const emptySummaryAtom = Atom.make<ToolkitPolicySummaryObservation>(
    EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  );
  const expandedCalls: Array<ThreadId> = [];
  const expandedAtoms = new Map<ThreadId, Atom.Atom<ThreadToolsReadState>>();

  const workspace: TeamHostWorkspaceView = {
    key: 1,
    label: "Team Lab",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: false,
    shell: shellAtom,
    thread: (id) => {
      let atom = threadAtoms.get(id);
      if (atom === undefined) {
        atom = Atom.make(
          AsyncResult.success<OrchestrationV2ThreadProjection | null>(
            threadProjections.get(id) ?? null,
          ),
        );
        threadAtoms.set(id, atom);
      }
      return atom;
    },
    tools: (id, expanded) => {
      if (!expanded) return collapsedAtom;
      let atom = expandedAtoms.get(id);
      if (atom === undefined) {
        atom = Atom.make(() => {
          expandedCalls.push(id);
          return threadToolsReadFixtures.teamViewer.state;
        });
        expandedAtoms.set(id, atom);
      }
      return atom;
    },
    toolsTarget: (id) =>
      Atom.make((get) => {
        const currentShell = get(shellAtom);
        const snapshot = currentShell._tag === "Success" ? currentShell.value : null;
        return resolveThreadToolsTarget(
          id,
          (candidateId) =>
            threadProjections.get(candidateId)?.thread ??
            snapshot?.threads.find((candidate) => candidate.id === candidateId) ??
            snapshot?.archivedThreads.find((candidate) => candidate.id === candidateId) ??
            null,
        );
      }),
    toolsSummary: () => emptySummaryAtom,
    send: null,
  };

  using screen = renderWorkspace(registry, workspace);

  // Open stranded grandchild whose intermediate ancestor is missing from shell: zero Tools reads.
  const strandedButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Stranded native grandchild"),
  );
  expect(strandedButton).toBeDefined();
  act(() => strandedButton!.click());
  const strandedDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(strandedDisclosure).not.toBeNull();
  act(() => strandedDisclosure!.click());
  expect(expandedCalls).toEqual([]);
  expect(screen.container.textContent).toContain("attribution is unavailable");
  expect(screen.container.textContent).not.toContain("Default");

  // Go back and open grandchild with complete lineage to an archived non-native owner:
  // passes selected thread ID so the shared Team Host controller resolves the archived owner.
  const backButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Back to threads"),
  );
  expect(backButton).toBeDefined();
  act(() => backButton!.click());

  const resolvedButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Resolved native grandchild"),
  );
  expect(resolvedButton).toBeDefined();
  act(() => resolvedButton!.click());
  const resolvedDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"][aria-label^="Tools"]',
  ) as HTMLButtonElement | null;
  expect(resolvedDisclosure).not.toBeNull();
  act(() => resolvedDisclosure!.click());
  expect(expandedCalls).toEqual([resolvedGrandChildId]);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain(
    "Follows the owning thread's read-only tool gate.",
  );
  expect(screen.container.textContent).not.toContain("Provider");
});

it("uses shared Team Host toolsTarget and passes the selected threadId when the owner is omitted from shell", () => {
  const registry = AtomRegistry.make();
  const baseShellThread = shellSnapshot.threads[0]!;
  const warmOnlyOwnerId = ThreadId.make("team-host-warm-only-owner");
  const nativeChildId = ThreadId.make("team-host-warm-only-child");
  const restrictedSummary = {
    version: 1 as const,
    revision: 2,
    off: ["browser" as const],
    unknownOffCount: 0,
    restrictedWork: "active" as const,
  };
  const nativeChildShell = {
    ...baseShellThread,
    id: nativeChildId,
    title: "Warm-owner native child",
    creationSource: "provider" as const,
    lineage: {
      rootThreadId: warmOnlyOwnerId,
      parentThreadId: warmOnlyOwnerId,
      relationshipToParent: "subagent" as const,
    },
  };
  // Shell intentionally OMITS warmOnlyOwnerId — only shared toolsTarget knows it from warm detail.
  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>({
      ...shellSnapshot,
      threads: [nativeChildShell],
      archivedThreads: [],
    }),
  );
  const childProjection: OrchestrationV2ThreadProjection = {
    ...threadProjection,
    thread: {
      ...threadProjection.thread,
      id: nativeChildId,
      title: nativeChildShell.title,
      creationSource: "provider",
      lineage: nativeChildShell.lineage,
    },
  };
  const threadAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ThreadProjection | null>(childProjection),
  );
  const collapsedAtom = Atom.make<ThreadToolsReadState>({ status: "collapsed" });
  const toolsCalls: Array<{ readonly id: ThreadId; readonly expanded: boolean }> = [];
  const summaryCalls: Array<ThreadId> = [];
  const summaryAtom = Atom.make<ToolkitPolicySummaryObservation>({
    summary: restrictedSummary,
    present: true,
    source: "detail",
    hasObservedSummary: true,
    removalCount: 0,
    versionKey: "present:1:2:active:0:browser",
  });
  const expandedAtom = Atom.make<ThreadToolsReadState>({
    status: "ready",
    snapshot: {
      ...threadToolsReadFixtures.teamViewer.state.snapshot,
      threadId: warmOnlyOwnerId,
    },
    attribution: {
      kind: "owning_thread",
      ownerThreadId: warmOnlyOwnerId,
      ownerTitle: "Warm-only owner",
    },
  });
  const workspace: TeamHostWorkspaceView = {
    key: 9,
    label: "Team Lab",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: false,
    shell: shellAtom,
    thread: () => threadAtom,
    tools: (id: ThreadId, expanded: boolean) => {
      toolsCalls.push({ id, expanded });
      return expanded ? expandedAtom : collapsedAtom;
    },
    toolsSummary: (id: ThreadId) => {
      summaryCalls.push(id);
      return summaryAtom;
    },
    toolsTarget: (id: ThreadId) =>
      Atom.make<ThreadToolsTargetResolution>(
        id === nativeChildId
          ? {
              kind: "owning_thread",
              targetThreadId: warmOnlyOwnerId,
              ownerTitle: "Warm-only owner",
            }
          : { kind: "self", targetThreadId: id },
      ),
    send: null,
  };

  using screen = renderWorkspace(registry, workspace);
  const childButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Warm-owner native child"),
  );
  expect(childButton).toBeDefined();
  act(() => childButton!.click());

  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 1 off");
  expect(summaryCalls).toContain(nativeChildId);
  expect(summaryCalls).not.toContain(warmOnlyOwnerId);

  act(() => disclosure!.click());
  expect(toolsCalls.some((call) => call.id === nativeChildId && call.expanded)).toBe(true);
  expect(toolsCalls.some((call) => call.id === warmOnlyOwnerId)).toBe(false);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain(
    "Follows the owning thread's read-only tool gate.",
  );
  expect(screen.container.textContent).not.toContain("attribution is unavailable");
});

it("renders Context policy status for viewer, enables editing for trusted operator, and removes edit on downgrade or expiry", async () => {
  const registry = AtomRegistry.make();
  const ptId = ProviderThreadId.make("team-mobile-pt");
  const sessionId = ProviderSessionId.make("team-mobile-sess");
  const cmdId = CommandId.make("team-mobile-cmd");
  const policyProjection: OrchestrationV2ThreadProjection = {
    ...threadProjection,
    thread: {
      ...threadProjection.thread,
      activeProviderThreadId: ptId,
      contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
      contextPolicyRevision: cmdId,
    },
    effectiveContextPolicy: {
      key: { source: "thread", revision: cmdId },
      policy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
    },
    providerThreads: [
      {
        id: ptId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "native-team",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        nativeMetadata: { modelSelection },
        contextUsage: { usedTokens: 40_000, maxTokens: 200_000 },
        contextPolicyBinding: {
          key: { source: "thread", revision: cmdId },
          basis: { modelSelection, windowTokens: 200_000 },
          attachment: {
            providerThreadId: ptId,
            providerSessionId: sessionId,
            nativeThreadId: "native-team",
            generation: "g-1",
          },
          result: { status: "applied", target: { mode: "threshold", atTokens: 120_000 } },
        },
      },
    ],
  };
  const serverConfig: AgentPanelConfig = {
    environment: { capabilities: { threadContextPolicy: true } },
    providers: [
      {
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Team Claude",
        models: [],
        auth: { status: "authenticated" },
        capabilities: {
          context: {
            usageReporting: "live",
            manualCompaction: true,
            autoCompaction: {
              mode: "native",
              threadPolicy: {
                mode: "native",
                thresholds: 1,
                canDisableRoutine: true,
                scope: "request",
                applies: "nextRequest",
                limits: { minTokens: 10_000, maxTokens: 190_000 },
              },
            },
          },
        },
      },
    ],
  };
  const setContextPolicy = vi.fn(
    async (_threadId: ThreadId, _policy: ThreadContextPolicy | null, _cmd: CommandId) => ({
      ok: true as const,
    }),
  );
  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>(shellSnapshot),
  );
  const threadAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ThreadProjection | null>(policyProjection),
  );
  const configAtom = Atom.make(AsyncResult.success<AgentPanelConfig | null>(serverConfig));
  const viewerWorkspace: TeamHostWorkspaceView = {
    key: 10,
    label: "Team Lab",
    teamLabel: "Alpha",
    phase: "connected",
    canSend: false,
    shell: shellAtom,
    serverConfig: configAtom,
    thread: () => threadAtom,
    threadSynchronized: () => Atom.make(true),
    tools: () => Atom.make<ThreadToolsReadState>({ status: "collapsed" }),
    toolsSummary: () => Atom.make(EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION),
    toolsTarget: (id: ThreadId) => Atom.make({ kind: "self", targetThreadId: id }),
    send: null,
    setContextPolicy: null,
  };

  using screen = renderWorkspace(registry, viewerWorkspace);
  const threadButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Team host task"),
  );
  act(() => threadButton!.click());
  expect(screen.container.textContent).toContain("Compaction policy");
  expect(screen.container.textContent).toContain("Applied");
  expect(screen.container.textContent).toContain("Compact at 120,000 tokens");
  expect(
    [...screen.container.querySelectorAll("button")].some((b) => b.textContent === "Edit policy"),
  ).toBe(false);

  // Trusted operator gets the editor and dispatches through setContextPolicy.
  const operatorWorkspace: TeamHostWorkspaceView = {
    ...viewerWorkspace,
    canSend: true,
    send: async () => "sent",
    setContextPolicy,
  };
  screen.rerender(operatorWorkspace);
  const editButton = [...screen.container.querySelectorAll("button")].find(
    (b) => b.textContent === "Edit policy",
  );
  expect(editButton).toBeDefined();
  act(() => editButton!.click());
  const applyButton = [...screen.container.querySelectorAll("button")].find(
    (b) => b.textContent === "Apply",
  );
  await act(async () => {
    applyButton!.click();
  });
  expect(setContextPolicy).toHaveBeenCalledOnce();
  expect(setContextPolicy.mock.calls[0]![0]).toBe(threadId);
  expect(setContextPolicy.mock.calls[0]![1]).toEqual({
    mode: "threshold",
    at: { unit: "tokens", value: 120_000 },
  });

  // Downgrade removes Edit policy immediately while keeping status.
  screen.rerender(viewerWorkspace);
  expect(screen.container.textContent).toContain("Compaction policy");
  expect(
    [...screen.container.querySelectorAll("button")].some((b) => b.textContent === "Edit policy"),
  ).toBe(false);

  // Expiry removes Edit policy immediately.
  screen.rerender({ ...operatorWorkspace, phase: "connecting", canSend: false });
  expect(
    [...screen.container.querySelectorAll("button")].some((b) => b.textContent === "Edit policy"),
  ).toBe(false);
});
