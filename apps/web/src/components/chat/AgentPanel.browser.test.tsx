import "~/index.css";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  selectAgentPanel,
  type AgentPanel as AgentPanelData,
} from "@t3tools/client-runtime/state/threads";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type ContextPolicyCapability,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
  type ThreadContextPolicy,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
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

vi.mock("./agentPanel.logic", () => ({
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
    const atom = mockState.directToolsAtom!;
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
    const atom = mockState.linkedToolsAtom!;
    const state = useAtomValue(atom);
    return expanded ? state : { status: "collapsed" as const };
  },
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { AgentPanel, LinkedAgentPanel } from "./AgentPanel";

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

function setup(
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
    setup({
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

    setup({ directState: narrowFixtures[0].state });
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
    setup({ directState: threadToolsReadFixtures.stopped.state });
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
    setup({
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
    setup({ linkedState: threadToolsReadFixtures.linked.state });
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
    setup({ directState: threadToolsReadFixtures.ownerWarm.state });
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
            idleCompaction: "onReturn",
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
    setup({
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

    // Read-only viewer: sees honest status + Claude idle compaction still active, NO Edit or bypass buttons.
    setup({ panel: parkedPanel, canEditContextPolicy: false });
    await using screen = await render(directPanelElement(ref, 300));
    await expect.element(screen.getByText("Saved, not applied", { exact: true })).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Claude idle compaction is still active because Off is not applied on this session.",
        ),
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
    setup({ panel: linkedPanel, canEditContextPolicy: true });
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
    setup({ panel, canEditContextPolicy: true });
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
    setup({ panel, canEditContextPolicy: true });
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
