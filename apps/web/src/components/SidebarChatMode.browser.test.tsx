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
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { __resetWindowSidebarModeForTests } from "../hooks/useChatMode";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../state/entities";
import {
  type EnvironmentPresentation,
  readEnvironments,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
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

describe("Sidebar Code / Chat mode", () => {
  it("switches between Code and Chat views, groups chats by date, and handles an offline primary", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => {
      __resetWindowSidebarModeForTests();
      __setClientSettingsForTests(previousSettings);
    });
    __resetWindowSidebarModeForTests();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "code",
      primaryChatEnvironmentId: null,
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
      __resetWindowSidebarModeForTests();
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope);
    });
    __resetWindowSidebarModeForTests();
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
});
