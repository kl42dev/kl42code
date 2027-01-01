import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import * as previewActions from "../components/preview/previewActionBus";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as scratchProject from "../hooks/useScratchProject";
import * as threadStarter from "../hooks/useHandleNewThread";
import * as entities from "../state/entities";
import * as environmentsState from "../state/environments";
import * as teamScope from "../state/teamScope";
import * as projectsState from "../state/projects";
import * as session from "../state/session";
import { Atom } from "effect/reactivity";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import { useUiStateStore } from "../uiStateStore";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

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

describe("new thread commands", () => {
  it.each([
    { mode: "normal", count: 2, command: "chat.new", picker: true },
    { mode: "boring", count: 2, command: "chat.new", picker: true },
    { mode: "boring", count: 1, command: "chat.new", picker: false },
    { mode: "boring", count: 2, command: "chat.newLocal", picker: false },
  ] as const)("$mode sidebar, $count projects, $command: picker=$picker", (scenario) => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")].slice(0, scenario.count));
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    using storedProject = vi.spyOn(storage, "getLocalStorageItem").mockReturnValue("local:active");
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const startLocal = vi.fn();
    using _starter = vi
      .spyOn(threadStarter, "createWebThreadStarter")
      .mockReturnValue(async ({ code }) => {
        const destination = typeof code === "function" ? code() : code;
        if (destination) startLocal(destination);
        return null;
      });
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    storedProject.mockReturnValue("local:idle");
    commands[scenario.command]!(event);

    if (scenario.picker) {
      expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
      expect(startLocal).not.toHaveBeenCalled();
    } else {
      expect(openPicker).not.toHaveBeenCalled();
      expect(startLocal).toHaveBeenCalledOnce();
      expect(startLocal.mock.calls[0]![0].projectRef).toEqual({
        environmentId: "local",
        projectId: scenario.count === 1 ? "active" : "idle",
      });
    }
  });

  it("starts chat.new on the sidebar's environment, not the open thread's", () => {
    const [laptop, studio] = [EnvironmentId.make("laptop"), EnvironmentId.make("studio")];
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/api",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/api.git",
      },
    };
    using _projects = vi.spyOn(entities, "readProjects").mockReturnValue(
      [laptop, studio].map((environmentId) => ({
        ...project(`api-${environmentId}`),
        environmentId,
        repositoryIdentity,
      })),
    );
    using _environments = vi.spyOn(environmentsState, "readEnvironments").mockReturnValue(
      [laptop, studio].map(
        (environmentId) =>
          ({
            environmentId,
            label: environmentId,
            entry: { enabled: true },
          }) as unknown as environmentsState.EnvironmentPresentation,
      ),
    );
    using _thread = vi
      .spyOn(entities, "readThreadShell")
      .mockReturnValue(
        makeThreadFixture({ environmentId: laptop, projectId: ProjectId.make("api-laptop") }),
      );
    const previousUi = useUiStateStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useUiStateStore.setState(previousUi, true));
    useUiStateStore.setState({ sidebarEnvironmentId: studio, sidebarProjectScopeKeys: [] });
    const destinations: unknown[] = [];
    using _starter = vi
      .spyOn(threadStarter, "createWebThreadStarter")
      .mockReturnValue(async ({ code }) => {
        destinations.push(typeof code === "function" ? code() : code);
        return null;
      });
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ params: { environmentId: laptop, threadId: "open" } }] },
    } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    register.mock.calls[0]![0]["chat.new"]!(event);
    register.mock.calls[0]![0]["chat.newLocal"]!(event);

    // A team that shares only the studio leaves the laptop out in the same way.
    useUiStateStore.setState({ sidebarEnvironmentId: null });
    using _scope = vi.spyOn(teamScope, "readTeamScope").mockReturnValue({
      team: null,
      includes: (environmentId) => environmentId === studio,
      settled: true,
    });
    register.mock.calls[0]![0]["chat.new"]!(event);

    expect(destinations).toEqual([
      { projectRef: { environmentId: studio, projectId: "api-studio" } },
      { projectRef: { environmentId: laptop, projectId: "api-laptop" } },
      { projectRef: { environmentId: studio, projectId: "api-studio" } },
    ]);
  });

  it("routes chat.new and chat.newLocal through the Chat resolver while Chat is shown", () => {
    const envPrimary = EnvironmentId.make("env-primary");
    const envOther = EnvironmentId.make("env-other");
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "chat",
      primaryChatEnvironmentId: envPrimary,
    });
    using _readEnvs = vi.spyOn(environmentsState, "readEnvironments").mockReturnValue([
      {
        environmentId: envPrimary,
        label: "Primary",
        entry: { enabled: true },
        connection: { phase: "offline", error: null, traceId: null },
        serverConfig: null,
      } as unknown as environmentsState.EnvironmentPresentation,
      {
        environmentId: envOther,
        label: "Other",
        entry: { enabled: true },
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          scratchWorkspaceRoot: "/scratch",
          settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: true },
          environment: { capabilities: { offerChatSetting: true } },
        },
      } as unknown as environmentsState.EnvironmentPresentation,
    ]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const openScratchProject = vi.fn().mockResolvedValue(null);
    using _scratch = vi.spyOn(scratchProject, "createScratchProjectActions").mockReturnValue({
      scratchWorkspaceRootFor: () => "/scratch",
      scratchEnvironmentId: () => envOther,
      openScratchProject,
    });
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    commands["chat.new"]!(event);
    expect(openPicker).toHaveBeenCalledWith({
      open: "new-chat",
      chatPrimary: expect.objectContaining({ environmentId: envPrimary }),
    });
    expect(openScratchProject).not.toHaveBeenCalled();

    openPicker.mockClear();
    commands["chat.newLocal"]!(event);
    expect(openPicker).toHaveBeenCalledWith({
      open: "new-chat",
      chatPrimary: expect.objectContaining({ environmentId: envPrimary }),
    });
    expect(openScratchProject).not.toHaveBeenCalled();

    // Legacy "new without project" keeps its own target.
    commands["chat.newWithoutProject"]!(event);
    expect(openScratchProject).toHaveBeenCalledWith(envOther);
  });
  it("asks before starting on a saved environment while the client's primary registers", async () => {
    const savedId = EnvironmentId.make("saved-remote");
    const remote = {
      environmentId: savedId,
      label: "Saved remote",
      entry: { enabled: true },
      connection: { phase: "connected" },
      serverConfig: {
        scratchWorkspaceRoot: "/scratch",
        settings: DEFAULT_SERVER_SETTINGS,
        environment: { capabilities: { offerChatSetting: true } },
      },
    } as unknown as environmentsState.EnvironmentPresentation;
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "chat",
    });
    using _environments = vi.spyOn(environmentsState, "readEnvironments").mockReturnValue([remote]);
    const openScratchProject = vi.fn().mockResolvedValue(null);
    using _scratch = vi.spyOn(scratchProject, "createScratchProjectActions").mockReturnValue({
      scratchWorkspaceRootFor: () => "/scratch",
      scratchEnvironmentId: () => savedId,
      openScratchProject,
    });
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const startThread = threadStarter.createWebThreadStarter({} as AnyRouter);
    await startThread({ mode: "chat" });
    expect(openPicker).toHaveBeenCalledExactlyOnceWith({ open: "new-chat" });
    expect(openScratchProject).not.toHaveBeenCalled();

    await startThread({
      mode: "chat",
      chat: {
        chosenPrimary: {
          environmentId: savedId,
          label: remote.label,
          connectionPhase: remote.connection.phase,
          serverConfig: remote.serverConfig,
          presentation: remote,
        },
      },
    });
    expect(openScratchProject).toHaveBeenCalledExactlyOnceWith(savedId);
  });
});

describe("preview commands", () => {
  it.each([
    { command: "preview.find", action: "find" },
    { command: "preview.refresh", action: "refresh" },
    { command: "preview.focusUrl", action: "focus-url" },
  ] as const)("$command reaches the right panel on a draft thread", ({ command, action }) => {
    const draftId = DraftId.make("draft-1");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("active") },
        draftId,
      );
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));
    using _scope = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
    using dispatch = vi.spyOn(previewActions, "dispatchPreviewAction").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ routeId: "/_chat/draft/$draftId", params: { draftId } }] },
    } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    register.mock.calls[0]![0][command]!(event);

    expect(dispatch).toHaveBeenCalledWith(action);
  });
});
