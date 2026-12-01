import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { validateSkillsRouteSearch } from "../skills/skillsRouteSearch";
import type { SkillsTarget } from "../skills/useSkillsManager";
import { SkillsSettings } from "./SkillsSettings";

const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));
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
vi.mock("../skills/SkillsManager", () => ({
  SkillsManager(props: SkillsTarget) {
    launch(props);
    return <p>Skills view</p>;
  },
}));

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
    launch.mockClear();
    const root = createRootRoute();
    const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
    const settings = createRoute({ getParentRoute: () => chat, path: "settings" });
    const skills = createRoute({
      getParentRoute: () => settings,
      path: "skills",
      validateSearch: validateSkillsRouteSearch,
      component: SkillsSettings,
    });
    const router = createRouter({
      routeTree: root.addChildren([chat.addChildren([settings.addChildren([skills])])]),
      history: createMemoryHistory({ initialEntries: [`/settings/skills${query}`] }),
      disableGlobalCatchBoundary: true,
    });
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
      draftProjectId: project,
      ...(connectScope ? { connectScope, packageTools: true, requestedTab: "connect" } : {}),
    });
  },
);
