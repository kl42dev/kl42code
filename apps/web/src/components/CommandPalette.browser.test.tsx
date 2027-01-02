import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import { threadTasksFixtures } from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import { EnvironmentId, ProjectId, ThreadId, type ServerConfig } from "@t3tools/contracts";
import { GTProvider } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import type { DraftThreadState } from "../composerDraftStore";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import deTranslations from "../i18n/translations/de.json";
import koTranslations from "../i18n/translations/ko.json";
import { startWorkspaceFocus, workspaceAreaProps } from "../lib/workspaceFocus";
import { useRightPanelStore } from "../rightPanelStore";
import { ThreadTasksOverrideProvider } from "../state/threadTasks";
import { makeThreadFixture } from "../test-fixtures";
import type { ThreadRouteTarget } from "../threadRoutes";
import type { Project, Thread } from "../types";
import { AgentPanel } from "./chat/AgentPanel";
import { openAgentTasks } from "./chat/agentPanel.logic";
import { CommandPalette } from "./CommandPalette";
import { toastManager } from "./ui/toast";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  activeDraftThread: null as DraftThreadState | null,
  routeTarget: null as ThreadRouteTarget | null,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
  tasksEnvironment: null as EnvironmentId | null,
  handleNewThread: vi.fn(async () => undefined),
  captainsEnvironment: null as EnvironmentId | null,
  canOperate: true,
}));
vi.mock("../state/session", async (original) => {
  const actual = await original<typeof import("../state/session")>();
  const { Atom } = await import("effect/reactivity");
  const tasksConfig = Atom.make<ServerConfig | null>({
    environment: { capabilities: { threadTasksV1: true } },
  } as ServerConfig);
  return {
    ...actual,
    readEnvironmentScope: (...args: Parameters<typeof actual.readEnvironmentScope>) =>
      args[0] === entities.captainsEnvironment
        ? entities.canOperate
        : actual.readEnvironmentScope(...args),
    environmentSession: {
      ...actual.environmentSession,
      initialConfigValueAtom: (environmentId: EnvironmentId) =>
        environmentId === entities.tasksEnvironment
          ? tasksConfig
          : actual.environmentSession.initialConfigValueAtom(environmentId),
    },
  };
});
vi.mock("../state/environments", async (original) => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    useEnvironments: () => {
      const result = actual.useEnvironments();
      const environmentId = entities.captainsEnvironment;
      return environmentId === null
        ? result
        : {
            ...result,
            environments: [
              {
                environmentId,
                label: "Local",
                entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
                connection: { phase: "connected" },
                serverConfig: {
                  settings: { ...DEFAULT_SERVER_SETTINGS, captainsEnabled: true },
                  environment: { capabilities: {}, platform: { os: "darwin", arch: "arm64" } },
                  providers: [],
                  availableEditors: [],
                },
              },
            ] as unknown as typeof result.environments,
          };
    },
  };
});
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useStartThread: () => entities.handleNewThread,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      activeDraftThread: entities.activeDraftThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  useVisibleThreadShells: () => entities.threads,
  useDelegatedUnderParent: () => entities.delegatedUnderParent,
}));
vi.mock("../hooks/useThreadRouteTarget", async (original) => {
  const actual = await original<typeof import("../hooks/useThreadRouteTarget")>();
  return {
    ...actual,
    useThreadRouteTarget: () => entities.routeTarget ?? actual.useThreadRouteTarget(),
  };
});

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.activeDraftThread = state.activeDraftThread ?? null;
  entities.routeTarget = state.routeTarget ?? null;
  entities.tasksEnvironment = state.tasksEnvironment ?? null;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
  entities.captainsEnvironment = state.captainsEnvironment ?? null;
  entities.canOperate = state.canOperate ?? true;
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it.each(["thread", "project"] as const)("opens Skills at the active %s target", async (tab) => {
    const environmentId = EnvironmentId.make("skills-remote");
    const id = ThreadId.make("skills-thread");
    const projectId = ProjectId.make("skills-project");
    const activeThread = makeThreadFixture({ id, environmentId, projectId });
    setup(
      tab === "thread"
        ? { activeThread }
        : {
            activeDraftThread: {
              threadId: id,
              projectId,
              environmentId,
              logicalProjectKey: "skills-project",
              createdAt: "2026-03-04T00:00:00.000Z",
              runtimeMode: activeThread.runtimeMode,
              interactionMode: activeThread.interactionMode,
              branch: null,
              worktreePath: null,
              envMode: "local",
              startFromOrigin: false,
            },
          },
    );
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Open Skills" });
    await page.getByRole("option", { name: /Open Skills/ }).click();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe("/settings/skills");
      expect(screen.router?.state.location.search).toMatchObject({
        machine: environmentId,
        tab,
        ...(tab === "thread" ? { thread: id } : { draftProject: projectId }),
      });
    });
  });

  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      delegatedUnderParent: new Set([threadKey({ environmentId, threadId: delegatedId })]),
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("starts a thread in an open copy when the current project's copy is archived", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example/acme",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/acme.git",
      },
    };
    const archived = {
      ...makeProject("acme"),
      repositoryIdentity,
      archivedAt: "2026-03-02T00:00:00.000Z",
    };
    const open = {
      ...makeProject("acme"),
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    };
    setup({
      projects: [archived, open],
      activeThread: makeThreadFixture({
        environmentId: archived.environmentId,
        projectId: archived.id,
      }),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await page.getByRole("option", { name: /acme/i }).click();

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        mode: "code",
        code: {
          projectRef: {
            environmentId: open.environmentId,
            projectId: open.id,
          },
        },
      }),
    );
  });

  it.each([true, false])("offers a new captain only to who can run it: %s", async (canOperate) => {
    const project = makeProject("acme");
    setup({
      projects: [project],
      activeThread: makeThreadFixture({
        environmentId: project.environmentId,
        projectId: project.id,
      }),
      captainsEnvironment: project.environmentId,
      canOperate,
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });
    await expect.element(page.getByRole("option", { name: /New thread in acme/ })).toBeVisible();
    const row = page.getByRole("option", { name: /New captain in acme/ });
    if (!canOperate) {
      await expect.element(row).not.toBeInTheDocument();
      return;
    }
    using addToast = vi.spyOn(toastManager, "add");
    await expect.element(row).toBeVisible();
    const option = row.element() as HTMLElement;
    // The grant ends before the palette renders again, which would take the row away.
    entities.canOperate = false;
    option.click();
    await vi.waitFor(() => expect(addToast).toHaveBeenCalledOnce());
    expect(entities.handleNewThread).not.toHaveBeenCalled();
  });

  it("restores focus to the real pre-palette opener when opening Tasks via Enter and closing Agent, and scopes heading focus to the target thread (P2-4)", async () => {
    const environmentId = EnvironmentId.make("local");
    const otherThreadId = ThreadId.make("thread-a");
    const targetThreadId = ThreadId.make("thread-b");
    const targetRef = scopeThreadRef(environmentId, targetThreadId);
    const otherRef = scopeThreadRef(environmentId, otherThreadId);
    const idleState: ThreadTasksState = threadTasksFixtures.idle.frames.reduce(
      (acc, frame) => reduceThreadTasks(acc, { kind: "frame", connectionId: "c1", frame }),
      reduceThreadTasks(initialThreadTasksState, {
        kind: "connect",
        connectionId: "c1",
        owner: { environmentId, threadId: targetThreadId },
        mode: "direct",
      }),
    );

    setup({
      threads: [
        makeThreadFixture({ environmentId, id: otherThreadId, title: "Other thread" }),
        makeThreadFixture({ environmentId, id: targetThreadId, title: "Target thread" }),
      ],
      routeTarget: { kind: "server", threadRef: targetRef },
    });
    useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);

    function Harness() {
      const targetPanel = useRightPanelStore(
        (store) => store.byThreadKey[scopedThreadKey(targetRef)],
      );
      const isTargetAgentOpen =
        targetPanel?.isOpen === true &&
        targetPanel.surfaces.some(
          (surface) => surface.id === targetPanel.activeSurfaceId && surface.kind === "agent",
        );

      return (
        <ThreadTasksOverrideProvider value={{ getDirectState: () => idleState }}>
          <CommandPalette>
            <div {...workspaceAreaProps("content", 1)}>
              <button type="button">Fallback content button</button>
              <button type="button">Composer toolbar opener</button>
              <button type="button" onClick={() => openAgentTasks(targetRef)}>
                Keyboard shortcut opener
              </button>
            </div>
            {/* A hidden surface for the same thread must NOT consume the heading focus request. */}
            <div {...workspaceAreaProps("panel", 2)} hidden data-testid="hidden-target-panel">
              <div data-right-panel-surface-content>
                <AgentPanel
                  threadRef={targetRef}
                  config={null}
                  projectPath={null}
                  environmentLabel="Local"
                  compactDisabled
                  compactTarget={null}
                  onCompact={() => undefined}
                />
              </div>
            </div>
            {/* Another thread's Tasks heading already mounted first in DOM order. */}
            <div {...workspaceAreaProps("panel", 3)} data-testid="other-thread-panel">
              <div data-right-panel-surface-content>
                <AgentPanel
                  threadRef={otherRef}
                  config={null}
                  projectPath={null}
                  environmentLabel="Local"
                  compactDisabled
                  compactTarget={null}
                  onCompact={() => undefined}
                />
              </div>
            </div>
            {isTargetAgentOpen ? (
              <div {...workspaceAreaProps("panel", 4)} data-testid="target-thread-panel">
                <button
                  type="button"
                  onClick={() => useRightPanelStore.getState().closeSurface(targetRef, "agent")}
                >
                  Close panel
                </button>
                <div data-right-panel-surface-content>
                  <AgentPanel
                    threadRef={targetRef}
                    config={null}
                    projectPath={null}
                    environmentLabel="Local"
                    compactDisabled
                    compactTarget={null}
                    onCompact={() => undefined}
                  />
                </div>
              </div>
            ) : null}
          </CommandPalette>
        </ThreadTasksOverrideProvider>
      );
    }

    await using screen = await render(<Harness />, {
      router: `/${environmentId}/${targetThreadId}`,
    });
    const stopWorkspaceFocus = startWorkspaceFocus(screen.router!);
    using _workspaceFocus = { [Symbol.dispose]: stopWorkspaceFocus };

    const opener = screen.getByRole("button", { name: "Composer toolbar opener", exact: true });
    (opener.element() as HTMLElement).focus();
    expect(document.activeElement).toBe(opener.element());

    openCommandPalette();
    const searchInput = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(searchInput).toHaveFocus();
    await userEvent.fill(searchInput, "Open agent panel");
    await expect.element(page.getByRole("option", { name: /Open agent panel/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();

    // Target thread's visible Tasks heading (NOT the hidden or other thread's heading) receives focus.
    const targetPanel = screen.getByTestId("target-thread-panel");
    await expect.element(targetPanel).toBeVisible();
    const targetHeading = targetPanel.getByRole("heading", { name: "Tasks", exact: true });
    await vi.waitFor(() => expect(document.activeElement).toBe(targetHeading.element()));
    expect(
      useRightPanelStore.getState().agentSectionTargetByThreadKey[scopedThreadKey(targetRef)],
    ).toBeUndefined();

    // Closing the Agent panel must return focus to the real pre-palette opener button.
    await targetPanel.getByRole("button", { name: "Close panel", exact: true }).click();
    await expect.element(targetPanel).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(opener.element()));

    // Opening via direct keyboard action and closing via store close restores that opener too.
    const keyboardOpener = screen.getByRole("button", {
      name: "Keyboard shortcut opener",
      exact: true,
    });
    (keyboardOpener.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(targetPanel).toBeVisible();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        targetPanel.getByRole("heading", { name: "Tasks", exact: true }).element(),
      ),
    );
    await act(() => {
      useRightPanelStore.getState().close(targetRef);
    });
    await expect.element(targetPanel).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(keyboardOpener.element()));
  });

  it.each([
    ["de", "Aufgaben", deTranslations],
    ["ko", "작업", koTranslations],
  ] as const)(
    "matches the localized Tasks label (%s: %s) in Command Palette search and opens the Agent panel (P3-2)",
    async (locale, localizedTasksLabel, translations) => {
      const environmentId = EnvironmentId.make("local");
      const targetThreadId = ThreadId.make("thread-localized");
      const targetRef = scopeThreadRef(environmentId, targetThreadId);

      setup({
        threads: [
          makeThreadFixture({ environmentId, id: targetThreadId, title: "Localized thread" }),
        ],
        routeTarget: { kind: "server", threadRef: targetRef },
        tasksEnvironment: environmentId,
      });
      useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);

      await using screen = await render(
        <GTProvider locale={locale} translations={{ [locale]: translations as never }}>
          <CommandPalette>{null}</CommandPalette>
        </GTProvider>,
        { router: `/${environmentId}/${targetThreadId}` },
      );

      try {
        openCommandPalette({ query: localizedTasksLabel });
        const option = page.getByRole("option", { name: /Open agent panel/ });
        await expect.element(option).toBeVisible();
        await option.click();

        await vi.waitFor(() => {
          const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(targetRef)];
          expect(panel?.isOpen).toBe(true);
          expect(panel?.activeSurfaceId).toBe("agent");
        });
      } finally {
        // GTProvider updates a module-level locale singleton; restore English before subsequent tests.
        await screen.rerender(
          <GTProvider locale="en" translations={{ en: {} }}>
            {null}
          </GTProvider>,
        );
      }
    },
  );

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl+1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        mode: "code",
        code: {
          projectRef: {
            environmentId: EnvironmentId.make("local"),
            projectId: ProjectId.make("lima"),
          },
        },
      }),
    );
  });

  it("matches Open agent panel when searching tools on a thread route", async () => {
    const environmentId = EnvironmentId.make("local");
    const threadId = ThreadId.make("tools-palette-thread");
    const thread = makeThreadFixture({ environmentId, id: threadId, title: "Palette tools test" });
    setup({ threads: [thread], activeThread: thread });
    useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
    const rootRoute = createRootRoute({ component: Outlet });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      component: () => <CommandPalette>{null}</CommandPalette>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([threadRoute]),
      history: createMemoryHistory({ initialEntries: [`/${environmentId}/${threadId}`] }),
      disableGlobalCatchBoundary: true,
    });
    await router.load();
    await using _screen = await render(<RouterProvider router={router} />, {
      // Uses a typed /$environmentId/$threadId route so useThreadRouteTarget resolves params.
      router: false,
    });

    openCommandPalette({ query: "tools" });
    const openAgentOption = page.getByRole("option", { name: /Open agent panel/ });
    await expect.element(openAgentOption).toBeVisible();
    await openAgentOption.click();

    await vi.waitFor(() => {
      const panel =
        useRightPanelStore.getState().byThreadKey[scopedThreadKey({ environmentId, threadId })];
      expect(panel?.isOpen).toBe(true);
      expect(panel?.surfaces.some((surface) => surface.kind === "agent")).toBe(true);
    });
  });
});
