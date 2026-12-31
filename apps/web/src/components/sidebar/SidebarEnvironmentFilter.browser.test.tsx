import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  assignSidebarProjects,
  SIDEBAR_UNGROUPED_ID,
} from "@t3tools/client-runtime/state/sidebar-groups";
import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { TeamScopes } from "@t3tools/client-runtime/state/team-scope";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useHandleNewThread, useStartThread } from "../../hooks/useHandleNewThread";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { FOCUSED_SIDEBAR_GROUP_KEY, FOCUSED_SIDEBAR_GROUP_SCHEMA } from "../../sidebarGroupFocus";
import {
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import {
  type EnvironmentPresentation,
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { teamScopesAtom } from "../../state/teamScope";
import { makeThreadFixture } from "../../test-fixtures";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { Project } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { requestThreadReveal } from "./routeReveal";
import { SidebarTeamSwitcher } from "./SidebarTeamSwitcher";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./SidebarChrome", () => ({
  SidebarChromeHeader: (
    props: Omit<Parameters<typeof SidebarTeamSwitcher>[0], "onSelect"> & {
      onSelectTeam: (teamId: string | null) => void;
    },
  ) =>
    props.teams.length === 0 ? null : (
      <SidebarTeamSwitcher {...props} onSelect={props.onSelectTeam} />
    ),
  SidebarChromeFooter: () => null,
}));
vi.mock("../../state/teamScope", async () => {
  const { Atom } = await import("effect/reactivity");
  const teamScopesAtom = Atom.make({ teams: [], shares: new Map() }).pipe(Atom.keepAlive);
  const everything = () => ({ team: null, includes: () => true, settled: true });
  return { teamScopesAtom, useTeamScope: everything, readTeamScope: everything };
});

const LAPTOP = EnvironmentId.make("laptop");
const STUDIO = EnvironmentId.make("studio");
const SERVER = EnvironmentId.make("server");

const config = {
  scratchWorkspaceRoot: null,
  settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: false },
  environment: { capabilities: {} },
  keybindings: [],
} as unknown as EnvironmentServerConfig;

function project(environmentId: EnvironmentId, name: string): Project {
  return {
    id: ProjectId.make(`${name}-${environmentId}`),
    environmentId,
    title: name,
    workspaceRoot: `/${environmentId}/${name}`,
    repositoryIdentity: {
      canonicalKey: `github.com/acme/${name}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://github.com/acme/${name}.git`,
      },
      displayName: name,
    },
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function thread(owner: Project, title: string) {
  return makeThreadFixture({
    id: ThreadId.make(title),
    environmentId: owner.environmentId,
    projectId: owner.id,
    title,
  });
}

const running = {
  status: "running" as const,
  activeRunId: RunId.make("active-run"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** "api" is on the laptop and the studio, "notes" on the laptop, and the server is empty. */
function setup(cleanup: DisposableStack, settings: Partial<ClientSettings>) {
  const previousSettings = getClientSettings();
  const previousUi = useUiStateStore.getState();
  cleanup.defer(() => {
    __setClientSettingsForTests(previousSettings);
    useUiStateStore.setState(previousUi, true);
  });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...settings });
  useUiStateStore.setState({
    sidebarEnvironmentId: null,
    sidebarProjectScopeKeys: [],
    sidebarTeamId: null,
  });
  const environments = [
    { environmentId: STUDIO, label: "Studio" },
    { environmentId: LAPTOP, label: "Laptop" },
    { environmentId: SERVER, label: "Build server" },
  ];
  const ids = environments.map(({ environmentId }) => environmentId);
  vi.mocked(useEnvironments).mockReturnValue({
    environments: environments.map(
      (environment) =>
        ({
          ...environment,
          entry: { enabled: true },
          connection: { phase: "connected", error: null, traceId: null },
          serverConfig: config,
        }) as unknown as EnvironmentPresentation,
    ),
    isReady: true,
  } as ReturnType<typeof useEnvironments>);
  vi.mocked(useEnvironmentIdentities).mockReturnValue(environments);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue(ids);
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LAPTOP);
  vi.mocked(useServerConfigs).mockReturnValue(new Map(ids.map((id) => [id, config])));
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    defaultProjectFallbackReady: true,
    routeDraftId: null,
    routeThreadRef: null,
  });
  const startThread = vi.fn().mockResolvedValue(null);
  vi.mocked(useStartThread).mockReturnValue(startThread);
  const apiLaptop = project(LAPTOP, "api");
  const apiStudio = project(STUDIO, "api");
  const notes = project(LAPTOP, "notes");
  vi.mocked(useProjects).mockReturnValue([apiLaptop, apiStudio, notes]);
  const threads = {
    laptop: thread(apiLaptop, "Laptop api thread"),
    studio: thread(apiStudio, "Studio api thread"),
    notes: thread(notes, "Laptop notes thread"),
  };
  vi.mocked(useQuietThreadShells).mockReturnValue(Object.values(threads));
  vi.mocked(useQuietThreadShell).mockImplementation(
    (ref) => Object.values(threads).find(({ id }) => id === ref?.threadId) ?? null,
  );
  return { apiLaptop, apiStudio, notes, startThread, threads };
}

const sidebar = (routeReveal: Parameters<typeof Sidebar>[0]["routeReveal"]) => (
  <SidebarProvider>
    <Sidebar routeReveal={routeReveal} />
  </SidebarProvider>
);

/** The "notes" project sits in the Personal group. */
const personalGroup: Partial<ClientSettings> = {
  sidebarGroupsEnabled: true,
  sidebarGroups: [{ id: "personal", name: "Personal" }],
  sidebarGroupAssignments: assignSidebarProjects(
    { groups: [{ id: "personal", name: "Personal" }], assignments: {} },
    [{ environmentId: LAPTOP, projectId: ProjectId.make("notes-laptop") }],
    "personal",
  ).assignments,
};

const row = (title: string) => page.getByText(title, { exact: true });
const filterButton = (name: string) => page.getByRole("combobox", { name, exact: true });

async function chooseEnvironment(from: string, to: string) {
  await userEvent.click(page.getByRole("button", { name: `Environment: ${from}`, exact: true }));
  await userEvent.click(page.getByRole("menuitemradio", { name: to, exact: true }));
}

describe("sidebar environment filter", () => {
  it("combines with the project filter in one open popup and explains an empty list", async () => {
    using cleanup = new DisposableStack();
    setup(cleanup, {});
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));
    await expect.element(row("Studio api thread")).toBeVisible();

    await userEvent.click(filterButton("Filter threads by project or environment"));
    await expect.element(page.getByRole("option", { name: "notes" })).toBeVisible();
    await chooseEnvironment("All environments", "Studio");
    await expect.element(row("Laptop api thread")).not.toBeInTheDocument();
    await expect.element(row("Studio api thread")).toBeInTheDocument();
    // The popup stays open on the machine's projects, ready for typing and arrow keys.
    await expect.element(page.getByRole("option", { name: "notes" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("combobox", { name: "Search projects" })).toHaveFocus();
    await userEvent.keyboard("api{Enter}");
    await expect.element(filterButton("Filter threads: api on Studio")).toBeInTheDocument();

    await userEvent.click(filterButton("Filter threads: api on Studio"));
    await chooseEnvironment("Studio", "Build server");
    await userEvent.keyboard("{Escape}");
    // The project has no checkout there, so its scope reads as all projects.
    await expect.element(page.getByText("No threads on Build server")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Show all environments" }));
    await expect.element(filterButton("Filter threads by project: api")).toBeInTheDocument();
    await expect.element(row("Laptop api thread")).toBeVisible();
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
  });

  it("keeps an opened thread visible until the user filters it out", async () => {
    using cleanup = new DisposableStack();
    const { threads } = setup(cleanup, {});
    const drafts = useComposerDraftStore.getState();
    cleanup.defer(() => useComposerDraftStore.setState(drafts, true));
    useUiStateStore.setState({ sidebarEnvironmentId: STUDIO });
    const known = useEnvironments();
    const notesRoute = {
      kind: "server",
      threadRef: { environmentId: LAPTOP, threadId: threads.notes.id },
    } as const;
    const routeReveal = { observedKey: null, pendingKey: null };

    // Startup opens a laptop thread before the saved machine is discovered.
    vi.mocked(useThreadRouteTarget).mockReturnValue(notesRoute);
    vi.mocked(useEnvironments).mockReturnValue({
      ...known,
      environments: known.environments.filter(({ environmentId }) => environmentId !== STUDIO),
    });
    await using screen = await render(sidebar(routeReveal));
    await expect.element(row("Laptop notes thread")).toBeVisible();
    vi.mocked(useEnvironments).mockReturnValue(known);
    await screen.rerender(sidebar(routeReveal));
    await expect.element(row("Laptop notes thread")).toBeVisible();
    expect(useUiStateStore.getState().sidebarEnvironmentId).toBeNull();

    await userEvent.click(filterButton("Filter threads by project or environment"));
    await chooseEnvironment("All environments", "Studio");
    await userEvent.keyboard("{Escape}");
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();

    // Back from a draft is a new visit to the same thread.
    const draftId = DraftId.make("studio-draft");
    drafts.setProjectDraftThreadId(
      { environmentId: STUDIO, projectId: ProjectId.make("api-studio") },
      draftId,
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "draft", draftId });
    await screen.rerender(sidebar(routeReveal));
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    vi.mocked(useThreadRouteTarget).mockReturnValue(notesRoute);
    await screen.rerender(sidebar(routeReveal));
    await expect.element(row("Laptop notes thread")).toBeVisible();
  });

  it("combines with a project filter and group focus, which give way to an opened thread", async () => {
    using cleanup = new DisposableStack();
    const { threads } = setup(cleanup, personalGroup);
    const focus = (groupId: string | null) =>
      writeLocalStorageValue(
        FOCUSED_SIDEBAR_GROUP_KEY,
        groupId,
        null,
        FOCUSED_SIDEBAR_GROUP_SCHEMA,
      );
    cleanup.defer(() => focus(null));
    const scope = ["github.com/acme/api"];
    const hideAll = () => {
      focus("personal");
      useUiStateStore.setState({ sidebarEnvironmentId: STUDIO, sidebarProjectScopeKeys: scope });
    };
    hideAll();
    const routeReveal = { observedKey: null, pendingKey: null };
    await using screen = await render(sidebar(routeReveal));

    // An empty list names every filter, and each one can be cleared on its own.
    await expect.element(page.getByText("No threads in Personal · api on Studio")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Show all environments" }));
    await expect.element(page.getByText("No threads in Personal · api yet")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Show all projects" }));
    await expect.element(row("Laptop notes thread")).toBeVisible();
    await expect.element(row("Laptop api thread")).not.toBeInTheDocument();

    // Only the focus hides this one, so the other filters stay.
    await act(hideAll);
    const open = (opened: (typeof threads)[keyof typeof threads]) => {
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: { environmentId: opened.environmentId, threadId: opened.id },
      });
      return screen.rerender(sidebar(routeReveal));
    };
    await open(threads.studio);
    await expect.element(row("Studio api thread")).toBeVisible();
    await expect.element(page.getByText("Focused: Personal")).not.toBeInTheDocument();
    expect(useUiStateStore.getState()).toMatchObject({
      sidebarEnvironmentId: STUDIO,
      sidebarProjectScopeKeys: scope,
    });

    // The other two hide this one, and the focus stays.
    await act(() => focus("personal"));
    await expect.element(row("Studio api thread")).not.toBeInTheDocument();
    await open(threads.notes);
    await expect.element(row("Laptop notes thread")).toBeVisible();
    await expect.element(page.getByText("Focused: Personal")).toBeVisible();
    expect(useUiStateStore.getState()).toMatchObject({
      sidebarEnvironmentId: null,
      sidebarProjectScopeKeys: [],
    });

    // Filters picked since hide the open thread, until the user opens it again.
    await act(hideAll);
    await screen.rerender(sidebar(routeReveal));
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    await act(() => requestThreadReveal({ environmentId: LAPTOP, threadId: threads.studio.id }));
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    await act(() => requestThreadReveal({ environmentId: LAPTOP, threadId: threads.notes.id }));
    await expect.element(row("Laptop notes thread")).toBeVisible();

    await act(() => focus(SIDEBAR_UNGROUPED_ID));
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "Laptop notes");
    await userEvent.keyboard("{Enter}");
    await expect.element(row("Laptop notes thread")).toBeVisible();
    await expect.element(page.getByText("Focused: Ungrouped")).not.toBeInTheDocument();
  });

  it("keeps a project choice that does not apply on the chosen environment", async () => {
    using cleanup = new DisposableStack();
    const { apiLaptop, apiStudio, notes, threads } = setup(cleanup, {});
    vi.mocked(useProjects).mockReturnValue([
      { ...apiLaptop, archivedAt: "2026-02-01T00:00:00.000Z" },
      apiStudio,
      notes,
    ]);
    const scope = ["github.com/acme/api"];
    useUiStateStore.setState({ sidebarEnvironmentId: LAPTOP, sidebarProjectScopeKeys: scope });
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: LAPTOP, threadId: threads.notes.id },
    });
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));

    await expect.element(row("Laptop notes thread")).toBeVisible();
    expect(useUiStateStore.getState()).toMatchObject({
      sidebarEnvironmentId: LAPTOP,
      sidebarProjectScopeKeys: scope,
    });
  });

  it("stays reachable and clearable without any project", async () => {
    using cleanup = new DisposableStack();
    setup(cleanup, {});
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    useUiStateStore.setState({ sidebarEnvironmentId: STUDIO });
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));

    await expect.element(filterButton("Filter threads by environment: Studio")).toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Show all environments" }));
    await expect.element(page.getByText("No projects yet")).toBeVisible();
    await expect
      .element(filterButton("Filter threads by project or environment"))
      .toBeInTheDocument();
  });

  it("starts new threads on the chosen environment", async () => {
    using cleanup = new DisposableStack();
    const { apiStudio, startThread } = setup(cleanup, { boringSidebarEnabled: true });
    useUiStateStore.setState({ sidebarEnvironmentId: STUDIO });
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));
    await expect.element(row("Studio api thread")).toBeInTheDocument();
    await expect.element(row("Laptop api thread")).not.toBeInTheDocument();

    const started = {
      mode: "code",
      code: { projectRef: { environmentId: STUDIO, projectId: apiStudio.id } },
    };
    await userEvent.click(page.getByRole("button", { name: "New thread in api" }));
    expect(startThread).toHaveBeenLastCalledWith(started);
    // The only project there, so the header button needs no picker.
    await userEvent.click(page.getByRole("button", { name: "New thread", exact: true }));
    expect(startThread).toHaveBeenCalledTimes(2);
    expect(startThread).toHaveBeenLastCalledWith(started);
  });

  it("leaves out sidebar groups with nothing on the chosen environment", async () => {
    using cleanup = new DisposableStack();
    setup(cleanup, { boringSidebarEnabled: true, ...personalGroup });
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));
    await expect.element(row("Personal")).toBeInTheDocument();

    await act(() => useUiStateStore.getState().setSidebarEnvironmentId(STUDIO));

    await expect.element(row("Studio api thread")).toBeInTheDocument();
    await expect.element(row("Personal")).not.toBeInTheDocument();
  });

  it("does not call a focused group empty while a closed folder or shelf holds its threads", async () => {
    using cleanup = new DisposableStack();
    const { threads } = setup(cleanup, { boringSidebarEnabled: true, ...personalGroup });
    const focus = (groupId: string | null) =>
      writeLocalStorageValue(
        FOCUSED_SIDEBAR_GROUP_KEY,
        groupId,
        null,
        FOCUSED_SIDEBAR_GROUP_SCHEMA,
      );
    cleanup.defer(() => focus(null));
    focus("personal");
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...threads.laptop, runtime: running },
      threads.notes,
    ]);
    await using _screen = await render(sidebar({ observedKey: null, pendingKey: null }));
    // The empty state repeats the focus notice's button.
    const unfocus = () => page.getByRole("button", { name: "Unfocus" }).elements();

    await expect.element(row("Laptop notes thread")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^notes/ }).first());
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    expect(unfocus()).toHaveLength(1);

    await act(() => {
      __setClientSettingsForTests({ ...getClientSettings(), boringSidebarEnabled: false });
      focus(SIDEBAR_UNGROUPED_ID);
    });
    await expect.element(page.getByText("Focused: Ungrouped")).toBeVisible();
    await expect.element(row("Working")).toBeVisible();
    await expect.element(row("Laptop api thread")).not.toBeInTheDocument();
    expect(unfocus()).toHaveLength(1);
  });

  it("covers one team's environments until a thread outside them is opened", async () => {
    using cleanup = new DisposableStack();
    const { threads } = setup(cleanup, {});
    const scopes = teamScopesAtom as Atom.Writable<TeamScopes>;
    cleanup.defer(() =>
      appAtomRegistry.set(scopes, { teams: [], shares: new Map(), status: "signed-out" }),
    );
    appAtomRegistry.set(scopes, {
      // "studio" is only shared, and the user has the laptop to themselves.
      teams: [
        { id: "acme", label: "Acme", environmentIds: new Set([STUDIO, SERVER]), onDevice: true },
        { id: "new", label: "Newco", environmentIds: new Set<EnvironmentId>(), onDevice: false },
      ],
      shares: new Map([[STUDIO, "acme"]]),
      status: "confirmed",
    });
    useUiStateStore.setState({ sidebarEnvironmentId: LAPTOP });
    const routeReveal = { observedKey: null, pendingKey: null };
    const ui = () => (
      <RegistryContext.Provider value={appAtomRegistry}>
        {sidebar(routeReveal)}
      </RegistryContext.Provider>
    );
    const chooseTeam = async (from: string, to: string) => {
      await userEvent.click(page.getByRole("button", { name: `Team: ${from}`, exact: true }));
      await userEvent.click(page.getByRole("menuitemradio", { name: to, exact: true }));
    };
    await using screen = await render(ui());
    await expect.element(row("Laptop notes thread")).toBeVisible();
    await expect.element(row("Studio api thread")).not.toBeInTheDocument();

    await chooseTeam("Personal", "Acme");
    await expect.element(row("Studio api thread")).toBeVisible();
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    await userEvent.click(filterButton("Filter threads by project or environment"));
    await userEvent.click(page.getByRole("button", { name: "Environment: All environments" }));
    const machines = () => page.getByRole("menuitemradio").elements();
    expect(machines().map((item) => item.textContent)).toEqual([
      "All environments",
      "Build server",
      "Studio",
    ]);
    await userEvent.keyboard("{Escape}{Escape}");

    const open = (opened: Pick<typeof threads.notes, "environmentId" | "id">) => {
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: { environmentId: opened.environmentId, threadId: opened.id },
      });
      return screen.rerender(ui());
    };
    await open(threads.studio);
    // A link to a thread that does not exist leaves the list and the next draft in the team.
    await open({ environmentId: LAPTOP, id: ThreadId.make("missing") });
    expect(useUiStateStore.getState()).toMatchObject({
      sidebarTeamId: "acme",
      sidebarEnvironmentId: LAPTOP,
    });
    await open(threads.notes);
    await expect.element(row("Laptop notes thread")).toBeVisible();
    expect(useUiStateStore.getState()).toMatchObject({
      sidebarTeamId: null,
      sidebarEnvironmentId: LAPTOP,
    });

    // The open thread does not hold the user in its scope.
    await chooseTeam("Personal", "Newco");
    await expect.element(row("Laptop notes thread")).not.toBeInTheDocument();
    await expect.element(page.getByRole("link", { name: "Add environments" })).toBeVisible();
  });
});
