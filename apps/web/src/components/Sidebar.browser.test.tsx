import { GTProvider } from "gt-react";
import * as environmentHooks from "../state/environments";
import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  assignSidebarProjects,
  assignSidebarThreads,
  deleteSidebarGroup,
  resolveSidebarProjectGroupId,
} from "@t3tools/client-runtime/state/sidebar-groups";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { dismissContextMenu, showContextMenuFallback } from "../contextMenuFallback";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread, useStartThread } from "../hooks/useHandleNewThread";
import { writeLocalStorageValue } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import { updateSidebarGroups } from "../sidebarGroups";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { THREAD_CONTEXT_DROP_EVENT, threadContextDropTargetProps } from "./chat/threadContextDrag";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function resetDraftStore(stack: DisposableStack) {
  const previous = useComposerDraftStore.getState();
  stack.defer(() => useComposerDraftStore.setState(previous, true));
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return useComposerDraftStore.getState();
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useStartThread).mockReturnValue(startThread);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith({
        mode: "code",
        code: { projectRef: currentProjectRef },
      });
    }
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    using stack = new DisposableStack();
    const drafts = resetDraftStore(stack);
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    drafts.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    drafts.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    resetDraftStore(stack);
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

function pointer(type: string, x: number, y: number) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

function installTestAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it.each(["flat", "folders"] as const)(
  "drags an independently grouped thread out of the %s sidebar until its row disappears",
  async (mode) => {
    await page.viewport(1400, 900);
    using stack = new DisposableStack();
    using _css = installTestAppCss();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    const activeProject = project("active");
    const [selected, member] = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const threadRef = { environmentId: activeProject.environmentId, threadId: selected.id };
    const groupId = `drag-${mode}`;
    const groups = [{ id: groupId, name: "Operations" }];
    const collapseKey = "t3code:sidebar:collapsed-groups";
    const previousCollapse = localStorage.getItem(collapseKey);
    stack.defer(() => {
      if (previousCollapse === null) localStorage.removeItem(collapseKey);
      else localStorage.setItem(collapseKey, previousCollapse);
    });
    localStorage.removeItem(collapseKey);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: mode === "folders",
      sidebarGroupsEnabled: true,
      sidebarGroups: groups,
      sidebarGroupAssignments: assignSidebarThreads({ groups, assignments: {} }, [member], groupId)
        .assignments,
    });
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([selected, member]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([activeProject.environmentId]);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            environment: { capabilities: {} },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider>
        <div style={{ width: 260, height: 700, display: "flex", flexDirection: "column" }}>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
        <div
          {...threadContextDropTargetProps()}
          data-testid="context-drop"
          style={{ position: "fixed", top: 10, right: 10, width: 100, height: 100 }}
        />
      </SidebarProvider>,
    );
    const target = screen.getByTestId("context-drop").element() as HTMLElement;
    const bounds = target.getBoundingClientRect();
    const x = bounds.x + 10;
    const y = bounds.y + 10;
    const row = screen.getByRole("button", { name: /^Thread 1\b/ });
    await expect.element(row).toBeVisible();
    const onDrop = vi.fn();
    target.addEventListener(THREAD_CONTEXT_DROP_EVENT, onDrop);
    using _release = {
      [Symbol.dispose]: () => {
        document.dispatchEvent(pointer("pointerup", -100, 100));
        target.removeEventListener(THREAD_CONTEXT_DROP_EVENT, onDrop);
      },
    };
    const dragOut = async () => {
      const source = row.element();
      const bounds = source.getBoundingClientRect();
      await act(() => {
        source.dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
        document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10));
      });
      await act(() => document.dispatchEvent(pointer("pointermove", x, y)));
      expect(target).toHaveAttribute("data-thread-context-over", "true");
    };

    // A selected thread that the filters hide stays out of the drop.
    const selection = useThreadSelectionStore.getState();
    stack.defer(selection.clearSelection);
    selection.toggleThread(scopedThreadKey({ ...threadRef, threadId: member.id }));
    selection.toggleThread("hidden-machine:hidden-thread");
    await dragOut();
    await act(() => document.dispatchEvent(pointer("pointerup", x, y)));
    expect(onDrop.mock.calls.map(([event]) => (event as CustomEvent).detail)).toEqual([
      [{ environmentId: member.environmentId, threadId: member.id }],
    ]);
    expect(row.element()).toHaveAttribute("data-sidebar-parent", `group:${groupId}`);
    if (mode === "folders") {
      await expect
        .element(screen.getByTestId("sidebar-row-folder").filter({ hasText: selected.title }))
        .toBeVisible();
    }

    await dragOut();
    await act(() =>
      writeLocalStorageValue(collapseKey, [groupId], [], Schema.Array(Schema.String)),
    );
    await expect.element(row).not.toBeInTheDocument();
    expect(target).not.toHaveAttribute("data-thread-context-over");
    await act(() => document.dispatchEvent(pointer("pointerup", x, y)));
    expect(onDrop).toHaveBeenCalledOnce();
  },
);

it.each(["flat", "folders"] as const)(
  "keeps project actions reachable for an empty project in the %s sidebar",
  async (mode) => {
    await page.viewport(1400, 900);
    using stack = new DisposableStack();
    using _css = installTestAppCss();
    const previousSettings = getClientSettings();
    const previousScope = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope));
    stack.defer(() => dismissContextMenu());
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    const empty = project("Empty project");
    const projectRef = { environmentId: empty.environmentId, projectId: empty.id };
    const groupId = `empty-project-${mode}`;
    const groups = [{ id: groupId, name: "Operations" }];
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: mode === "folders",
      sidebarGroupsEnabled: true,
      sidebarGroups: groups,
      sidebarGroupAssignments:
        mode === "folders"
          ? assignSidebarProjects({ groups, assignments: {} }, [projectRef], groupId).assignments
          : {},
    });
    vi.mocked(useProjects).mockReturnValue([empty]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: showContextMenuFallback },
      persistence: { setClientSettings: async () => {} },
    } as unknown as LocalApi);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByLabelText("Filter threads by project"));
    const option = page.getByRole("option", { name: "Empty project", exact: true });
    await expect.element(option).toBeVisible();
    if (mode === "flat") {
      await userEvent.click(option, { button: "right" });
      const move = page.getByRole("menuitem", { name: "Move to Group", exact: true });
      expect(move.element()).toBeVisible();
      await userEvent.click(move);
      await userEvent.click(page.getByRole("menuitemradio", { name: "Operations" }));
      await vi.waitFor(() => {
        const settings = getClientSettings();
        expect(
          resolveSidebarProjectGroupId(
            { groups: settings.sidebarGroups, assignments: settings.sidebarGroupAssignments },
            [projectRef],
          ),
        ).toBe(groupId);
      });
    } else {
      await userEvent.click(option);
      await expect
        .element(screen.getByLabelText("Filter threads by project: Empty project"))
        .toBeVisible();
      expect(
        screen.getByRole("button", { name: "New thread in Empty project" }).element(),
      ).toBeInTheDocument();
    }
  },
);

it("keeps a collapsed group's action status when its approval thread is open", async () => {
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  const activeProject = project("active");
  const approval = { ...threadShell(activeProject.id, 0), hasPendingApprovals: true };
  const running = {
    ...threadShell(activeProject.id, 1),
    runtime: {
      status: "running" as const,
      activeRunId: RunId.make("active-run"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const threadRef = { environmentId: activeProject.environmentId, threadId: approval.id };
  const groups = [{ id: "approval-group", name: "Operations" }];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarGroupsEnabled: true,
    sidebarGroups: groups,
    sidebarGroupAssignments: assignSidebarThreads(
      { groups, assignments: {} },
      [approval, running],
      "approval-group",
    ).assignments,
  });
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue([approval, running]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId: activeProject.environmentId, projectId: activeProject.id },
    defaultProjectFallbackReady: true,
    routeDraftId: null,
    routeThreadRef: threadRef,
  });
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const group = screen.getByRole("button", { name: /^Operations group/ });
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await act(() => (group.element() as HTMLButtonElement).click());
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText(approval.title)).toBeInTheDocument();
  await expect.element(screen.getByText(running.title)).not.toBeInTheDocument();
  await expect
    .element(screen.getByTestId("sidebar-group-status"))
    .toHaveAttribute("data-status", "action");
});

it("focuses a collapsed group, shelves included", async () => {
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  stack.defer(() => dismissContextMenu());
  for (const key of [
    "t3code:sidebar:collapsed-groups",
    "t3code:sidebar:focused-group",
    "t3code:sidebar:settled-expanded",
  ]) {
    const previous = localStorage.getItem(key);
    stack.defer(() => {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    });
    localStorage.removeItem(key);
  }
  localStorage.setItem("t3code:sidebar:settled-expanded", "true");
  const activeProject = project("active");
  const settled = (index: number) =>
    makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make(`settled-${index}`),
      title: `Settled thread ${index}`,
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
  const [ops, dev, loose] = [0, 1, 2].map((index) => threadShell(activeProject.id, index));
  const [opsSettled, looseSettled] = [settled(0), settled(1)];
  const groups = [
    { id: "ops", name: "Operations" },
    { id: "dev", name: "Development" },
  ];
  const assigned = assignSidebarThreads({ groups, assignments: {} }, [ops!, opsSettled], "ops");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarGroupsEnabled: true,
    sidebarGroups: groups,
    sidebarGroupAssignments: assignSidebarThreads(assigned, [dev!], "dev").assignments,
  });
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue([ops!, dev!, loose!, opsSettled, looseSettled]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        activeProject.environmentId,
        { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(readLocalApi).mockReturnValue({
    contextMenu: { show: showContextMenuFallback },
  } as unknown as LocalApi);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  const operations = screen.getByRole("button", { name: /^Operations group/ });
  await userEvent.click(operations);
  await expect.element(operations).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(screen.getByRole("button", { name: /^Operations group/ }), {
    button: "right",
  });
  await userEvent.click(page.getByRole("menuitem", { name: "Focus group" }));
  await expect.element(screen.getByText("Focused: Operations")).toBeVisible();
  await expect.element(screen.getByText(ops!.title)).toBeInTheDocument();
  await expect.element(screen.getByText(opsSettled.title)).toBeInTheDocument();
  for (const hidden of [dev!.title, loose!.title, looseSettled.title, "Development"]) {
    await expect.element(screen.getByText(hidden, { exact: true })).not.toBeInTheDocument();
  }
  await expect.element(screen.getByRole("button", { name: /^Ungrouped/ })).not.toBeInTheDocument();

  (screen.getByRole("button", { name: "Unfocus" }).element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(operations).toHaveFocus();
  await expect.element(operations).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Focused: Operations")).not.toBeInTheDocument();
  await expect.element(screen.getByText(dev!.title)).toBeInTheDocument();
  await expect.element(screen.getByText(looseSettled.title)).toBeInTheDocument();
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });

  it("lists a focused group's member below the page frontier and loads older pages on demand", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    for (const key of ["t3code:sidebar:focused-group", "t3code:sidebar:settled-expanded"]) {
      const previous = localStorage.getItem(key);
      stack.defer(() => {
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      });
    }
    localStorage.setItem("t3code:sidebar:settled-expanded", "false");
    localStorage.setItem("t3code:sidebar:focused-group", JSON.stringify("ops"));
    const activeProject = project("active");
    const settled = (id: string, title: string, settledAt: string) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(id),
        title,
        settledOverride: "settled",
        settledAt,
      });
    // Nonmembers fill the listed range; the member settled earlier, below the frontier.
    const nonmembers = Array.from({ length: 30 }, (_, index) =>
      settled(`other-${index}`, `Other settled ${index}`, "2026-02-01T00:00:00.000Z"),
    );
    const member = settled("member", "Member settled", "2025-12-01T00:00:00.000Z");
    const groups = [{ id: "ops", name: "Operations" }];
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarGroupsEnabled: true,
      sidebarGroups: groups,
      sidebarGroupAssignments: assignSidebarThreads({ groups, assignments: {} }, [member], "ops")
        .assignments,
    });
    const loadOlder = vi.fn();
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      environments: new Map([
        [
          activeProject.environmentId,
          {
            older: { before: "2026-01-01T00:00:00.000Z", beforeMs: 0, counts: new Map() },
            pages: {
              reads: [],
              frontier: { settledAt: "2026-01-15T00:00:00.000Z" },
              status: "ready" as const,
            },
          },
        ],
      ]),
      isListed: (thread) => thread.id !== member.id,
      loadOlder,
    }));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...nonmembers, member]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { scratchWorkspaceRoot: null } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByTestId("sidebar-settled-shelf-toggle")).toBeVisible();
    // Only the focus notice offers it; an empty state would offer it again.
    expect(screen.getByRole("button", { name: "Unfocus" }).elements()).toHaveLength(1);
    await userEvent.click(screen.getByTestId("sidebar-settled-shelf-toggle"));
    await expect.element(screen.getByText("Member settled")).toBeInTheDocument();
    await expect.element(screen.getByText("Other settled 0")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /^Show \d+ more$/ }))
      .not.toBeInTheDocument();
    const older = screen.getByRole("button", { name: "Load older threads", exact: true });
    await expect.element(older).toBeInTheDocument();
    await act(() => (older.element() as HTMLButtonElement).click());
    expect(loadOlder).toHaveBeenCalledOnce();

    const selection = useThreadSelectionStore.getState();
    stack.defer(selection.clearSelection);
    await act(() => selection.toggleThread(`${member.environmentId}:${member.id}`));
    await act(async () => {
      await updateSidebarGroups((state) => deleteSidebarGroup(state, "ops"));
    });
    expect(useThreadSelectionStore.getState().hasSelection()).toBe(false);
  });
});

it.each(["focus", "folder", "group-folder", "label", "history"] as const)(
  "project snooze keeps the %s view consistent",
  async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    const previousScope = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope));
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    for (const key of [
      "focused-group",
      "collapsed-groups",
      "settled-expanded",
      "snoozed-expanded",
    ]) {
      const name = "t3code:sidebar:" + key;
      const old = localStorage.getItem(name);
      stack.defer(() =>
        old === null ? localStorage.removeItem(name) : localStorage.setItem(name, old),
      );
      localStorage.removeItem(name);
    }
    if (scenario === "focus")
      localStorage.setItem("t3code:sidebar:focused-group", JSON.stringify("ops"));
    localStorage.setItem("t3code:sidebar:settled-expanded", "true");
    localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");
    const now = "2026-03-01T10:00:00.000Z";
    using _clock = fakeTimers({ now: Date.parse(now) });
    const repo = {
      ...project("Sleeping"),
      pinnedAt: now,
      snoozedAt: now,
      snoozedUntil:
        scenario === "history" ? "2026-03-01T10:00:10.000Z" : "2026-03-04T10:00:00.000Z",
    };
    const { environmentId } = repo;
    const groups = [{ id: "ops", name: "Operations" }];
    const grouped = scenario === "focus" || scenario === "group-folder";
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.endsWith("folder"),
      sidebarGroupsEnabled: grouped,
      sidebarGroups: groups,
      sidebarGroupAssignments: assignSidebarProjects(
        { groups, assignments: {} },
        [scopeProjectRef(environmentId, repo.id)],
        "ops",
      ).assignments,
    });
    const config = {
      scratchWorkspaceRoot: null,
      settings: { offerChat: false },
      environment: { capabilities: { projectSnooze: true } },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useProjects).mockReturnValue([repo]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useServerConfigs).mockReturnValue(new Map([[environmentId, config]]));
    using _env = vi.spyOn(environmentHooks, "useEnvironments").mockReturnValue({
      environments: [
        {
          environmentId,
          entry: { enabled: true },
          label: "Local",
          connection: { phase: "connected" },
          serverConfig: config,
        },
      ],
    } as unknown as ReturnType<typeof environmentHooks.useEnvironments>);
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      unloadedCount: () => (input.scopes.length ? 400 : 0),
    }));
    const sidebar = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(
      scenario === "label" ? (
        <GTProvider locale="de" translations={{ de: { "1c7254ae11bf7cdc": "{days} T." } as never }}>
          {sidebar()}
        </GTProvider>
      ) : (
        sidebar()
      ),
    );
    try {
      expect(screen.container.textContent).toContain("Sleeping");
      if (scenario === "label") expect(screen.container.textContent).toContain("3 T.");
      else if (scenario === "focus")
        expect(screen.getByRole("button", { name: "Unfocus", exact: true }).all()).toHaveLength(1);
      else if (scenario === "history") {
        expect(screen.container.textContent).not.toContain("400");
        expect(shelf.mock.calls.some(([input]) => input.expanded && input.scopes.length > 0)).toBe(
          false,
        );
        await act(() => vi.advanceTimersByTime(10_000));
        expect(screen.container.textContent).toContain("400");
      } else
        expect(screen.getByRole("button", { name: "New thread in Sleeping" }).all()).toHaveLength(
          0,
        );
    } finally {
      if (scenario === "label")
        await screen.rerender(
          <GTProvider locale="en" translations={{ en: {} }}>
            <div />
          </GTProvider>,
        );
    }
  },
);
