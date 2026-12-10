import { RegistryContext } from "@effect/atom-react";
import type { SkillsHeldState } from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsManager,
  createSkillsShellAdapter,
} from "@t3tools/client-runtime/state/skillsManager";
import { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { LibraryPackageId } from "@t3tools/contracts/library";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { ReactElement } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { mockSkillsFocus } from "../../../test/skillsAdapter";
import { validateSkillsRouteSearch } from "../skills/skillsRouteSearch";
import type { SkillsTarget } from "../skills/useSkillsManager";
import { SkillsSettings } from "./SkillsSettings";

const { launch } = vi.hoisted(() => ({
  launch: vi.fn<(props: SkillsTarget) => ReactElement>(),
}));
const decodeServerConfig = Schema.decodeSync(ServerConfig);
const environmentId = EnvironmentId.make("selected-machine");
const onlyMember = { id: ProjectId.make("local-checkout"), environmentId };
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: {
      kind: "project",
      environmentId,
      environmentIds: [environmentId],
      members: [onlyMember],
      group: {
        memberProjects: [onlyMember, { id: "another-checkout", environmentId: "other-machine" }],
      },
    },
    environment: null,
  })) as never,
}));
vi.mock(import("./SettingsScopeSentence"), async (original) => ({
  ...(await original()),
  SettingsScopeSentence: () => <p>All projects</p>,
}));
vi.mock(import("../skills/SkillsManager"), () => ({
  SkillsManager: (props: SkillsTarget) => launch(props),
}));
vi.mock(import("@t3tools/client-runtime/state/skillsManager"), async (original) => ({
  ...(await original()),
  createSkillsManager: vi.fn(),
}));

function skillsSettingsRouter(query: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const settings = createRoute({ getParentRoute: () => chat, path: "settings" });
  const skills = createRoute({
    getParentRoute: () => settings,
    path: "skills",
    validateSearch: validateSkillsRouteSearch,
    component: SkillsSettings,
  });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([settings.addChildren([skills])])]),
    history: createMemoryHistory({ initialEntries: [`/settings/skills${query}`] }),
    disableGlobalCatchBoundary: true,
  });
}

it.each([
  { query: "", label: "All projects", thread: null, project: onlyMember.id },
  { query: "?thread=saved", label: "Thread · saved", thread: "saved", project: onlyMember.id },
  { query: "?draftProject=draft", label: null, thread: null, project: "draft" },
  {
    query: "?connectScope=team%3A00000000-0000-4000-8000-000000000001&packageTools=true",
    label: "All projects",
    thread: null,
    project: onlyMember.id,
    connectScope: "team:00000000-0000-4000-8000-000000000001",
  },
])(
  "launches the concrete Skills target for $query",
  async ({ query, label, thread, project, connectScope }) => {
    launch.mockReset().mockReturnValue(<p>Skills view</p>);
    const router = skillsSettingsRouter(query);
    // This route tree provides the Skills-specific search context.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByText("Skills view")).toBeVisible();
    if (label) expect(screen.container.textContent).toContain(label);
    if (label === null) expect(screen.container.textContent).not.toContain("All projects");
    const target = launch.mock.lastCall?.[0] as SkillsTarget;
    expect(target.groupProjectIds).toBeUndefined();
    expect(target.context).toMatchObject({
      environmentId,
      savedThreadId: thread,
      fileViewer: thread ? "thread" : "none",
      draftProjectId: project,
      ...(connectScope ? { connectScope, packageTools: true, requestedTab: "connect" } : {}),
    });
  },
);

it("applies a cold exact package link after its explicit project arrives", async () => {
  using _focus = mockSkillsFocus();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const projectId = ProjectId.make("late-project");
  const filter = LibraryPackageId.make("review-kit");
  const held = Atom.make<SkillsHeldState>({ projects: [] });
  const config = decodeServerConfig({
    librarySkillSummaries: 1,
    environment: {
      environmentId,
      label: "Selected machine",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.0.0",
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
  });
  const environment = Atom.make({
    config,
    authorization: {
      socket: {},
      route: {},
      config,
      session: { authenticated: true, auth: config.auth },
    },
  });
  const allowed = Atom.make(true);
  const listSummaries = vi.fn(() =>
    Effect.succeed({ status: "ready" as const, items: [], nextCursor: null }),
  );
  const create = vi.mocked(createSkillsManager).mockReset();
  create.mockImplementation(({ registry, context, server, library, threads }) =>
    createSkillsShellAdapter({
      registry,
      context,
      held: () => held,
      environment: () => environment,
      commands: {
        ...server,
        ...library,
        ...threads,
        listLibrarySkillSummaries: {
          ...server.listLibrarySkillSummaries,
          permissionAtom: () => allowed,
          run: listSummaries,
        },
        readRevision: { ...library.readRevision, permissionAtom: () => allowed },
      },
      connect: () => {
        throw new Error("Unexpected Connect demand");
      },
    }),
  );
  const { SkillsManager } =
    await vi.importActual<typeof import("../skills/SkillsManager")>("../skills/SkillsManager");
  launch.mockReset().mockImplementation((props) => <SkillsManager {...props} />);
  const router = skillsSettingsRouter(
    `?tab=library&localPackageFilter=${filter}&draftProject=${projectId}`,
  );
  // The cold URL is delivered by the Settings route's own router.
  await using screen = await render(
    <RegistryContext value={registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );

  const apply = screen.getByRole("button", { name: "Filter", exact: true });
  const field = screen.getByRole("textbox", { name: "Exact package ID" });
  await expect.element(apply).toBeDisabled();
  const created = create.mock.results[0];
  if (created?.type !== "return") throw new Error("Skills did not create an adapter");
  const { getSnapshot } = created.value;
  expect(getSnapshot()).toMatchObject({
    visible: true,
    target: { project: null },
    localPackageFilterEdit: { apply: { enabled: false } },
  });
  expect(listSummaries).not.toHaveBeenCalled();

  const project = { environmentId, projectId, workspaceRoot: "/workspace/late-project" };
  await act(() => registry.set(held, { projects: [project] }));
  expect(getSnapshot()).toMatchObject({
    target: { project: { projectId } },
    localPackageFilterEdit: { apply: { enabled: true }, applied: filter },
  });
  expect(field.element()).toHaveValue(filter);
  expect(listSummaries).toHaveBeenCalledExactlyOnceWith(registry, {
    environmentId,
    input: { limit: 100, packageId: filter },
  });

  await field.fill("replacement-kit");
  await apply.click();
  expect(getSnapshot().localPackageFilterEdit?.applied).toBe("replacement-kit");
  await screen.getByRole("button", { name: "Clear filter" }).click();
  await act(() => registry.set(held, { projects: [] }));
  await act(() => registry.set(held, { projects: [project] }));
  expect(getSnapshot().localPackageFilterEdit?.applied).toBeNull();
  expect(field.element()).toHaveValue("");
});
