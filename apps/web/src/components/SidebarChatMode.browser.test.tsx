import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useUiStateStore } from "../uiStateStore";
import { Atom } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import * as localApi from "../localApi";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import * as chatMode from "../hooks/useChatMode";
import * as entities from "../state/entities";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import {
  type EnvironmentPresentation,
  readEnvironments,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import * as queries from "../state/queries";
import { olderSettledThreads } from "../state/threads";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/queries", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useChatMode", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../hooks/useScratchProject", { spy: true });
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_DEV = EnvironmentId.make("env-dev");

function makeConfig(
  offerChat: boolean,
  scratchWorkspaceRoot = "/scratch",
): EnvironmentServerConfig {
  return {
    scratchWorkspaceRoot,
    settings: { ...DEFAULT_SERVER_SETTINGS, offerChat },
    environment: {
      environmentId: ENV_A,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.0.0",
      capabilities: { offerChatSetting: true },
    },
    cwd: "/",
    keybindingsConfigPath: "",
    keybindings: [],
    issues: [],
    availableEditors: [],
  } as unknown as EnvironmentServerConfig;
}

function makeEnvPresentation(
  environmentId: EnvironmentId,
  label: string,
  phase: "connected" | "offline",
  serverConfig: EnvironmentServerConfig | null,
  enabled = true,
): EnvironmentPresentation {
  return {
    environmentId,
    label,
    displayUrl: null,
    isPrimary: environmentId === ENV_A,
    entry: { enabled },
    connection: { phase, error: null, traceId: null },
    serverConfig,
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentation;
}

function makeProject(
  environmentId: EnvironmentId,
  id: string,
  workspaceRoot: string,
  isScratch = false,
): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...(isScratch ? { isScratch: true as const } : {}),
  };
}

function localIso(localDateTime: string): string {
  return DateTime.toDate(DateTime.makeUnsafe(Date.parse(localDateTime))).toISOString();
}

function seedChatView(cleanup: DisposableStack) {
  const previousSettings = getClientSettings();
  cleanup.defer(() => {
    chatMode.__resetWindowSidebarModeForTests();
    __setClientSettingsForTests(previousSettings);
  });
  chatMode.__resetWindowSidebarModeForTests();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarMode: "chat",
    primaryChatEnvironmentId: ENV_A,
  });
  const configA = makeConfig(true, "/a/scratch");
  const configB = makeConfig(true, "/b/scratch");
  const configDev = makeConfig(false, "/dev/scratch");
  const environments = [
    makeEnvPresentation(ENV_A, "MacBook", "connected", configA),
    makeEnvPresentation(ENV_B, "Workstation", "connected", configB),
    makeEnvPresentation(ENV_DEV, "BuildBox", "connected", configDev),
  ];
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_A, ENV_B, ENV_DEV]);
  vi.mocked(useEnvironmentIdentities).mockReturnValue(
    environments.map(({ environmentId, label }) => ({ environmentId, label })),
  );
  vi.mocked(useEnvironments).mockReturnValue({
    environments,
    isReady: true,
  } as ReturnType<typeof useEnvironments>);
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [ENV_A, configA],
      [ENV_B, configB],
      [ENV_DEV, configDev],
    ]),
  );
}

describe("Sidebar Code / Chat mode", () => {
  it("switches between Code and Chat views, groups chats by date, and handles an offline primary", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => {
      chatMode.__resetWindowSidebarModeForTests();
      __setClientSettingsForTests(previousSettings);
    });
    chatMode.__resetWindowSidebarModeForTests();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "code",
      primaryChatEnvironmentId: ENV_A,
    });

    const configA = makeConfig(true, "/a/scratch");
    const configB = makeConfig(true, "/b/scratch");
    const configDev = makeConfig(false, "/dev/scratch");

    const projects = [
      makeProject(ENV_A, "repo-a", "/a/repo"),
      makeProject(ENV_A, "scratch-a", "/a/scratch", true),
      makeProject(ENV_B, "scratch-b", "/b/scratch", true),
      makeProject(ENV_DEV, "scratch-dev", "/dev/scratch", true),
    ];

    const nowLocalIso = localIso("2026-11-22T12:00:00");
    const codeCreatedAt = localIso("2026-11-22T10:00:00");
    const chatTodayAt = localIso("2026-11-22T11:30:00");
    const chatYesterdayAt = localIso("2026-11-21T15:00:00");
    const devScratchAt = localIso("2026-11-22T09:00:00");

    const threads = [
      makeThreadFixture({
        environmentId: ENV_A,
        projectId: ProjectId.make("repo-a"),
        id: ThreadId.make("code-thread"),
        title: "Refactor parser",
        createdAt: codeCreatedAt,
        updatedAt: codeCreatedAt,
      }),
      makeThreadFixture({
        environmentId: ENV_A,
        projectId: ProjectId.make("scratch-a"),
        id: ThreadId.make("chat-today"),
        title: "Explain SQLite WAL",
        createdAt: chatTodayAt,
        updatedAt: chatTodayAt,
      }),
      makeThreadFixture({
        environmentId: ENV_B,
        projectId: ProjectId.make("scratch-b"),
        id: ThreadId.make("chat-yesterday"),
        title: "Compare travel routes",
        createdAt: chatYesterdayAt,
        updatedAt: chatYesterdayAt,
        settledOverride: "settled",
        settledAt: chatYesterdayAt,
      }),
      makeThreadFixture({
        environmentId: ENV_DEV,
        projectId: ProjectId.make("scratch-dev"),
        id: ThreadId.make("dev-only-scratch"),
        title: "Dev scratch note",
        createdAt: devScratchAt,
        updatedAt: devScratchAt,
      }),
    ];

    const openScratchProject = vi.fn().mockResolvedValue(null);
    vi.mocked(createScratchProjectActions).mockReturnValue({
      scratchWorkspaceRootFor: () => "/a/scratch",
      scratchEnvironmentId: () => ENV_A,
      openScratchProject,
    });
    vi.mocked(useNowMinute).mockReturnValue(nowLocalIso.slice(0, 16));
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV_A);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_A, ENV_B, ENV_DEV]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: ENV_A, label: "MacBook" },
      { environmentId: ENV_B, label: "Workstation" },
      { environmentId: ENV_DEV, label: "BuildBox" },
    ]);
    vi.mocked(useEnvironments).mockReturnValue({
      environments: [
        makeEnvPresentation(ENV_A, "MacBook", "connected", configA),
        makeEnvPresentation(ENV_B, "Workstation", "connected", configB),
        makeEnvPresentation(ENV_DEV, "BuildBox", "connected", configDev),
      ],
      isReady: true,
    } as ReturnType<typeof useEnvironments>);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [ENV_A, configA],
        [ENV_B, configB],
        [ENV_DEV, configDev],
      ]),
    );
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: ENV_A, projectId: ProjectId.make("repo-a") },
      defaultProjectFallbackReady: true,
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    // Code mode shows the code thread and the dev-only scratch thread, not offered chats.
    await expect.element(screen.getByText("Refactor parser")).toBeInTheDocument();
    await expect.element(screen.getByText("Dev scratch note")).toBeInTheDocument();
    await expect.element(screen.getByText("Explain SQLite WAL")).not.toBeInTheDocument();

    // Switch to Chat mode from the sidebar header.
    await userEvent.click(screen.getByRole("button", { name: "Chat", exact: true }));

    await expect.element(screen.getByText("Today")).toBeInTheDocument();
    await expect.element(screen.getByText("Yesterday")).toBeInTheDocument();
    await expect.element(screen.getByText("Explain SQLite WAL")).toBeInTheDocument();
    await expect.element(screen.getByText("Compare travel routes")).toBeInTheDocument();
    await expect.element(screen.getByText("Refactor parser")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Dev scratch note")).not.toBeInTheDocument();

    const search = screen.getByRole("combobox", { name: "Search chats" });
    await search.fill("travel");
    const settledMatch = screen.getByRole("option", { name: /Compare travel routes/ });
    await expect
      .element(settledMatch.getByText("Compare travel routes"))
      .toHaveClass("font-normal");
    await search.fill("");

    // Primary offline: clicking New chat never silently starts on Workstation.
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_B, ENV_DEV]);
    const offlineEnvironments = [
      makeEnvPresentation(ENV_A, "MacBook", "offline", null),
      makeEnvPresentation(ENV_B, "Workstation", "connected", configB),
      makeEnvPresentation(ENV_DEV, "BuildBox", "connected", configDev),
    ];
    const showEnvironments = async (environments: EnvironmentPresentation[]) => {
      vi.mocked(readEnvironments).mockReturnValue(environments);
      vi.mocked(useEnvironments).mockReturnValue({
        environments,
        isReady: true,
      } as ReturnType<typeof useEnvironments>);
      await screen.rerender(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
    };
    await showEnvironments([
      offlineEnvironments[0]!,
      makeEnvPresentation(ENV_B, "Workstation", "offline", null),
      offlineEnvironments[2]!,
    ]);

    await userEvent.click(screen.getByRole("button", { name: "New chat", exact: true }));
    expect(openScratchProject).not.toHaveBeenCalled();
    await expect.element(screen.getByRole("alert")).toBeInTheDocument();
    await expect.element(screen.getByText(/MacBook is offline/)).toBeInTheDocument();

    const alternative = screen.getByRole("button", { name: "Workstation", exact: true });
    await expect.element(alternative).not.toBeInTheDocument();
    await showEnvironments(offlineEnvironments);
    await expect.element(alternative).toBeVisible();
    await showEnvironments([
      offlineEnvironments[0]!,
      makeEnvPresentation(ENV_B, "Workstation", "offline", null),
      offlineEnvironments[2]!,
    ]);
    await expect.element(alternative).not.toBeInTheDocument();
    await showEnvironments([
      makeEnvPresentation(ENV_A, "MacBook", "connected", configA),
      ...offlineEnvironments.slice(1),
    ]);
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await showEnvironments(offlineEnvironments);
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "New chat", exact: true }));

    // Explicitly choosing the offered alternative starts the chat there.
    await userEvent.click(screen.getByRole("button", { name: "Workstation" }));
    expect(openScratchProject).toHaveBeenCalledWith(ENV_B);

    // A sole disabled connection still has a configured destination.
    const disabled = [makeEnvPresentation(ENV_A, "MacBook", "offline", null, false)];
    vi.mocked(readEnvironments).mockReturnValue(disabled);
    vi.mocked(useEnvironments).mockReturnValue({
      environments: disabled,
      isReady: true,
    } as ReturnType<typeof useEnvironments>);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Primary chat environment: MacBook" }))
      .toBeVisible();
  });

  it("reveals a chat without widening Code's project scope", async () => {
    using cleanup = new DisposableStack();
    const previousSettings = getClientSettings();
    const previousScope = useUiStateStore.getState().sidebarProjectScopeKeys;
    cleanup.defer(() => {
      chatMode.__resetWindowSidebarModeForTests();
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope);
    });
    chatMode.__resetWindowSidebarModeForTests();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarMode: "code" });
    const repository = makeProject(ENV_A, "repo-a", "/a/repo");
    const scratch = makeProject(ENV_A, "scratch-a", "/a/scratch", true);
    const config = makeConfig(true, "/a/scratch");
    const scope = deriveLogicalProjectKeyFromSettings(
      repository,
      selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    );
    useUiStateStore.getState().setSidebarProjectScopeKeys([scope]);
    const chat = makeThreadFixture({
      id: ThreadId.make("chat-open"),
      environmentId: ENV_A,
      projectId: scratch.id,
      title: "The open conversation",
    });
    vi.mocked(useProjects).mockReturnValue([repository, scratch]);
    vi.mocked(useQuietThreadShells).mockReturnValue([chat]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV_A);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_A]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: ENV_A, label: "MacBook" },
    ]);
    vi.mocked(useEnvironments).mockReturnValue({
      environments: [makeEnvPresentation(ENV_A, "MacBook", "connected", config)],
      isReady: true,
    } as ReturnType<typeof useEnvironments>);
    vi.mocked(useServerConfigs).mockReturnValue(new Map([[ENV_A, config]]));
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByRole("combobox", { name: "Search threads" }))
      .toBeInTheDocument();

    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: ENV_A, threadId: chat.id },
    });
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText(chat.title, { exact: true })).toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([scope]);
  });

  it("searches remotely only for Chat projects on offering environments", async () => {
    using cleanup = new DisposableStack();
    seedChatView(cleanup);
    const scratch = makeProject(ENV_A, "scratch-a", "/a/scratch", true);
    vi.mocked(useProjects).mockReturnValue([
      scratch,
      makeProject(ENV_DEV, "scratch-dev", "/dev/scratch", true),
      makeProject(ENV_B, "repository", "/b/repo"),
    ]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    using query = vi.spyOn(queries, "useThreadSearch").mockReturnValue({
      matches: [],
      query: "",
      isPending: false,
      failed: false,
    });
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    await screen.getByRole("combobox", { name: "Search chats" }).fill("conversation");
    expect(query).toHaveBeenLastCalledWith([ENV_A], "conversation", { projectIds: [scratch.id] });

    vi.mocked(useProjects).mockReturnValue([makeProject(ENV_A, "repo-a", "/a/repo")]);
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={routeReveal} />
      </SidebarProvider>,
    );
    expect(query.mock.lastCall?.[0]).toEqual([]);
  });

  it.each(["loaded child", "exhausted shelf"] as const)(
    "does not advertise an older Chat page for the %s",
    async (scenario) => {
      using cleanup = new DisposableStack();
      seedChatView(cleanup);
      const scratch = makeProject(ENV_A, "scratch-a", "/a/scratch", true);
      const visible = makeThreadFixture({
        environmentId: ENV_A,
        projectId: scratch.id,
        id: ThreadId.make("visible"),
        title: "Visible chat",
      });
      const delegated = makeThreadFixture({
        environmentId: ENV_A,
        projectId: scratch.id,
        id: ThreadId.make("delegated"),
        title: "Delegated child",
        settledOverride: "settled",
        settledAt: "2026-09-01T12:00:00.000Z",
      });
      vi.mocked(useProjects).mockReturnValue([scratch]);
      vi.mocked(useQuietThreadShells).mockReturnValue(
        scenario === "loaded child" ? [visible, delegated] : [visible],
      );
      vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set([`${ENV_A}:${delegated.id}`]));
      cleanup.defer(() => vi.mocked(useDelegatedUnderParent).mockReset());
      const before = "2026-10-01T00:00:00.000Z";
      const shelf = Atom.make(
        new Map([
          [
            ENV_A,
            {
              older: { before, beforeMs: Date.parse(before), counts: new Map([[scratch.id, 1]]) },
              pages: {
                reads: [],
                frontier: scenario === "loaded child" ? { settledAt: before } : null,
                status: "pending" as const,
              },
            },
          ],
        ]),
      );
      const emptyShelf = Atom.make(new Map());
      using _shelf = vi
        .spyOn(olderSettledThreads, "shelfAtom")
        .mockImplementation((scopes) => (scopes.length === 0 ? emptyShelf : shelf));

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      await expect.element(screen.getByText(visible.title, { exact: true })).toBeInTheDocument();
      await expect
        .element(screen.getByText(delegated.title, { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Show 1 more" }))
        .not.toBeInTheDocument();
    },
  );

  it.each(["menu", "button"] as const)(
    "advances within Chat when discarding the open draft from its %s",
    async (via) => {
      using cleanup = new DisposableStack();
      seedChatView(cleanup);
      const draftId = DraftId.make("open-chat-draft");
      const scratch = makeProject(ENV_A, "scratch-a", "/a/scratch", true);
      const conversation = makeThreadFixture({
        id: ThreadId.make("other-chat"),
        environmentId: ENV_A,
        projectId: scratch.id,
      });
      vi.mocked(useProjects).mockReturnValue([scratch]);
      vi.mocked(useQuietThreadShells).mockReturnValue([conversation]);
      using _shells = vi.spyOn(entities, "readQuietThreadShells").mockReturnValue([conversation]);
      using _classification = vi.spyOn(chatMode, "readWebChatThreadContext").mockReturnValue({
        projectByKey: new Map([[`${ENV_A}:${scratch.id}`, scratch]]),
        serverConfigByEnvironmentId: new Map([[ENV_A, makeConfig(true, "/a/scratch")]]),
        connectedEnvironmentIds: new Set([ENV_A]),
      });
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId({ environmentId: ENV_A, projectId: scratch.id }, draftId);
      store.setPrompt(draftId, "Discard this draft");
      cleanup.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      Object.assign(screen.router!.state.matches.at(-1)!.params, { draftId });
      const draftOpenWhenLeaving: boolean[] = [];
      using navigate = vi.spyOn(screen.router!, "navigate").mockImplementation(async () => {
        draftOpenWhenLeaving.push(
          draftId in useComposerDraftStore.getState().draftThreadsByThreadKey,
        );
      });
      const api = localApi.readLocalApi()!;
      using _api = vi.spyOn(localApi, "readLocalApi").mockReturnValue({
        ...api,
        contextMenu: { ...api.contextMenu, show: vi.fn().mockResolvedValue("discard") },
      });
      if (via === "menu") {
        await userEvent.click(screen.getByTestId("sidebar-draft-row"), { button: "right" });
      } else {
        await userEvent.hover(screen.getByTestId("sidebar-draft-row"));
        await userEvent.click(screen.getByRole("button", { name: "Discard draft" }));
      }

      await expect.element(screen.getByTestId("sidebar-draft-row")).not.toBeInTheDocument();
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENV_A, threadId: conversation.id },
        replace: true,
      });
      // The draft route sends a missing draft home, which would override a later navigation.
      expect(draftOpenWhenLeaving).toEqual([true]);
    },
  );
});
