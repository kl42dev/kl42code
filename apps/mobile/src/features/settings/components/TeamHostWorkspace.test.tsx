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
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: () => {} },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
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
      text: "Ready on the team server. ![private](file:///example)",
      streaming: false,
      createdBy: "agent",
      creationSource: "server",
      createdAt: now,
      updatedAt: now,
      attachments: [],
    },
    {
      id: MessageId.make("msg-2"),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: "",
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      attachments: [
        { type: "image", id: "photo", name: "photo.png", mimeType: "image/png", sizeBytes: 12 },
      ],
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
  readonly send?: TeamHostWorkspaceView["send"];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly respond?: TeamHostWorkspaceView["respond"];
  readonly stop?: TeamHostWorkspaceView["stop"];
}) {
  const registry = AtomRegistry.make();
  const shellAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ShellSnapshot | null>(shellSnapshot),
  );
  const threadAtom = Atom.make(
    AsyncResult.success<OrchestrationV2ThreadProjection | null>(
      input.projection ?? threadProjection,
    ),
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
    send: input.send ?? (input.role === "trusted-operator" ? async () => "sent" : null),
    respond: input.respond ?? null,
    stop: input.stop ?? null,
  };
  return { registry, workspace, expandedCalls, threadAtom };
}

const runId = RunId.make("team-host-run-1");
const rootNodeId = NodeId.make("team-host-root");
const approvalRequest = (
  id: string,
  prompt: string,
  options?: ReadonlyArray<{
    readonly decision: "accept" | "acceptForSession" | "decline" | "cancel";
    readonly label: string;
  }>,
) => ({
  request: {
    id: RuntimeRequestId.make(id),
    nodeId: rootNodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command" as const,
    status: "pending" as const,
    responseCapability: {
      type: "live" as const,
      providerSessionId: ProviderSessionId.make("team-host-session"),
    },
    createdAt: now,
    resolvedAt: null,
  },
  item: {
    id: TurnItemId.make(`item-${id}`),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running" as const,
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "approval_request" as const,
    requestId: RuntimeRequestId.make(id),
    requestKind: "command" as const,
    prompt,
    ...(options === undefined ? {} : { options }),
  },
});
const firstApproval = approvalRequest("team-host-approval-1", "rm -rf build");
const secondApproval = approvalRequest("team-host-approval-2", "git push --force", [
  { decision: "acceptForSession", label: "Allow for this session" },
  { decision: "accept", label: "Yes, once" },
  { decision: "decline", label: "No" },
]);
const workingProjection: OrchestrationV2ThreadProjection = {
  ...threadProjection,
  runs: [
    {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: ProviderThreadId.make("team-host-provider-thread"),
      userMessageId: MessageId.make("msg-2"),
      rootNodeId,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  ],
  runtimeRequests: [firstApproval.request, secondApproval.request],
  turnItems: [firstApproval.item, secondApproval.item],
};

function openThread(container: HTMLElement) {
  act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Team host task"))!
      .click(),
  );
}

function buttonLabeled(container: HTMLElement, label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

function renderWorkspace(registry: AtomRegistry.AtomRegistry, workspace: TeamHostWorkspaceView) {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const openProject = vi.fn();
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <TeamHostWorkspace openProject={openProject} workspace={workspace} close={() => {}} />
      </RegistryContext.Provider>,
    ),
  );
  return {
    container,
    openProject,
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

  const projectButton = screen.container.querySelector(
    "button[aria-label*='Other project']",
  ) as HTMLButtonElement;
  act(() => projectButton.click());
  expect(screen.openProject).toHaveBeenCalledWith(`project:${projectId}`);
  const threadButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Team host task"),
  );
  expect(threadButton).toBeDefined();
  act(() => threadButton!.click());

  expect(screen.container.textContent).toContain(
    "Ready on the team server. ![private](file:///example)",
  );
  expect(screen.container.textContent).toContain("Attachment");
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

it("gates the Team Host reply on text and keeps a message the host did not take as the draft", async () => {
  const sent: string[] = [];
  const { registry, workspace } = makeWorkspace({
    role: "trusted-operator",
    fixtureState: threadToolsReadFixtures.teamOperator.state,
    send: async (_thread, text) => {
      sent.push(text);
      if (sent.length === 2) throw new Error("Transport closed");
      return sent.length === 1 ? "unavailable" : "sent";
    },
  });
  using screen = renderWorkspace(registry, workspace);
  act(() =>
    [...screen.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Team host task"))!
      .click(),
  );
  const input = screen.container.querySelector<HTMLInputElement>('input[aria-label="Message"]')!;
  const sendButton = () =>
    screen.container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
  expect(sendButton().disabled).toBe(true);

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "  check the logs  ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(sendButton().disabled).toBe(false);
  await act(async () => {
    sendButton().click();
    sendButton().click();
  });

  expect(sent).toEqual(["check the logs"]);
  expect(input.value).toBe("  check the logs  ");
  expect(screen.container.textContent).toContain("Could not send the message.");
  act(() => {
    setValue.call(input, "another message");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(screen.container.textContent).not.toContain("Could not send the message.");
  await act(async () => sendButton().click());
  expect(input.value).toBe("another message");
  expect(screen.container.textContent).toContain("Could not confirm the message.");
  await act(async () => sendButton().click());
  expect(input.value).toBe("");
  expect(sendButton().disabled).toBe(true);
  expect(sent).toEqual(["check the logs", "another message", "another message"]);
});

it("reviews live Team Host approvals one at a time with once-only choices and answers each once", async () => {
  const answers: Array<[string, string]> = [];
  let release!: (result: "sent" | "stale") => void;
  const { registry, workspace, threadAtom } = makeWorkspace({
    role: "trusted-operator",
    fixtureState: threadToolsReadFixtures.teamOperator.state,
    projection: workingProjection,
    respond: (_thread, requestId, decision) => {
      answers.push([requestId, decision]);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  using screen = renderWorkspace(registry, workspace);
  openThread(screen.container);

  expect(buttonLabeled(screen.container, "Stop the current run")).toBeNull();
  expect(screen.container.textContent).not.toContain("Waiting for approval on the host");
  expect(screen.container.textContent).toContain("Approval 1 of 2");
  expect(screen.container.textContent).toContain("rm -rf build");
  expect(screen.container.textContent).not.toContain("git push --force");
  expect(buttonLabeled(screen.container, "Allow session")).toBeNull();
  expect(buttonLabeled(screen.container, "Previous approval")!.disabled).toBe(true);

  act(() => buttonLabeled(screen.container, "Next approval")!.click());
  expect(screen.container.textContent).toContain("Approval 2 of 2");
  expect(screen.container.textContent).toContain("git push --force");
  expect(buttonLabeled(screen.container, "Allow for this session")).toBeNull();
  const allow = buttonLabeled(screen.container, "Yes, once")!;
  await act(async () => {
    allow.click();
    allow.click();
  });
  expect(answers).toEqual([["team-host-approval-2", "accept"]]);
  expect(buttonLabeled(screen.container, "No")!.disabled).toBe(true);
  expect(buttonLabeled(screen.container, "Previous approval")!.disabled).toBe(true);
  await act(async () => release("stale"));
  expect(screen.container.textContent).toContain(
    "This request changed on the host. Review it again.",
  );
  expect(buttonLabeled(screen.container, "No")!.disabled).toBe(false);

  await act(async () => buttonLabeled(screen.container, "No")!.click());
  expect(answers.at(-1)).toEqual(["team-host-approval-2", "decline"]);
  await act(async () => release("sent"));
  // The answered card stays disabled until the host drops the request.
  expect(buttonLabeled(screen.container, "No")!.disabled).toBe(true);
  act(() =>
    registry.set(
      threadAtom,
      AsyncResult.success<OrchestrationV2ThreadProjection | null>({
        ...workingProjection,
        runtimeRequests: [firstApproval.request],
      }),
    ),
  );
  expect(screen.container.textContent).not.toContain("Approval 1 of");
  expect(screen.container.textContent).toContain("rm -rf build");
  await act(async () => buttonLabeled(screen.container, "Deny")!.click());
  expect(answers.at(-1)).toEqual(["team-host-approval-1", "decline"]);
  const cancel = approvalRequest("cancel-only", "Open the browser?", [
    { decision: "cancel", label: "Cancel" },
  ]);
  act(() =>
    registry.set(
      threadAtom,
      AsyncResult.success<OrchestrationV2ThreadProjection | null>({
        ...workingProjection,
        runtimeRequests: [cancel.request],
        turnItems: [cancel.item],
      }),
    ),
  );
  expect(buttonLabeled(screen.container, "Cancel")!.disabled).toBe(true);
  await act(async () => release("sent"));
  expect(buttonLabeled(screen.container, "Cancel")!.disabled).toBe(false);
  await act(async () => buttonLabeled(screen.container, "Cancel")!.click());
  expect(answers.at(-1)).toEqual(["cancel-only", "cancel"]);
});

it("stops only the Team Host run on screen and reports a run that already changed", async () => {
  const stops: Array<string> = [];
  const results: Array<"stale" | "sent"> = ["stale", "sent"];
  const { registry, workspace, threadAtom } = makeWorkspace({
    role: "trusted-operator",
    fixtureState: threadToolsReadFixtures.teamOperator.state,
    projection: { ...workingProjection, runtimeRequests: [], turnItems: [] },
    respond: async () => "sent",
    stop: async (_thread, id) => {
      stops.push(id);
      return results.shift()!;
    },
  });
  using screen = renderWorkspace(registry, workspace);
  openThread(screen.container);

  await act(async () => buttonLabeled(screen.container, "Stop the current run")!.click());
  expect(stops).toEqual([runId]);
  expect(screen.container.textContent).toContain("The run already changed on the host.");
  await act(async () => buttonLabeled(screen.container, "Stop the current run")!.click());
  expect(stops).toEqual([runId, runId]);
  expect(buttonLabeled(screen.container, "Stopping…")!.disabled).toBe(true);

  const request = {
    ...firstApproval.item,
    type: "run_interrupt_request" as const,
    message: "Interrupt requested",
    status: "completed" as const,
  };
  act(() =>
    registry.set(
      threadAtom,
      AsyncResult.success<OrchestrationV2ThreadProjection | null>({
        ...workingProjection,
        runtimeRequests: [],
        turnItems: [{ ...request, unresponsiveAt: now }],
      }),
    ),
  );
  expect(buttonLabeled(screen.container, "Stopping…")).toBeNull();
  expect(screen.container.textContent).toContain("The host could not stop this run.");

  act(() =>
    registry.set(
      threadAtom,
      AsyncResult.success<OrchestrationV2ThreadProjection | null>({
        ...workingProjection,
        runs: [{ ...workingProjection.runs[0]!, status: "interrupted", completedAt: now }],
        runtimeRequests: [],
      }),
    ),
  );
  expect(buttonLabeled(screen.container, "Stop the current run")).toBeNull();
  expect(buttonLabeled(screen.container, "Stopping…")).toBeNull();
});

it("shows no Team Host approval or stop controls to a viewer", () => {
  const { registry, workspace } = makeWorkspace({
    role: "viewer",
    fixtureState: threadToolsReadFixtures.teamViewer.state,
    projection: workingProjection,
  });
  using screen = renderWorkspace(registry, workspace);
  openThread(screen.container);
  expect(screen.container.textContent).toContain("Waiting for approval on the host");
  expect(buttonLabeled(screen.container, "Allow once")).toBeNull();
  expect(buttonLabeled(screen.container, "Stop the current run")).toBeNull();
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
