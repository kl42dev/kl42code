import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  assignSidebarProjects,
  resolveSidebarProjectGroupId,
} from "@t3tools/client-runtime/state/sidebar-groups";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { scopedProjectKey } from "../lib/scopedEntities";
import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "./preferences";
import { environmentProjects } from "./projects";
import {
  mobileSidebarGroupsAtom,
  mobileSidebarProjectScopesAtom,
} from "./sidebar-group-preferences";

vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});

vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});

it("offers whole-project Group assignment across environments before any groups or threads exist", () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const checkout = (host: string): EnvironmentProject => ({
    environmentId: EnvironmentId.make(host),
    id: ProjectId.make("talkyto"),
    title: "Talkyto",
    workspaceRoot: `/${host}/talkyto`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/talkyto",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:example/talkyto.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  });
  const local = checkout("local");
  const remote = checkout("remote");
  const preferences = mobilePreferencesAtom as Atom.Writable<
    AsyncResult.AsyncResult<Preferences>,
    AsyncResult.AsyncResult<Preferences>
  >;
  const projects = environmentProjects.projectsAtom as Atom.Writable<
    readonly EnvironmentProject[],
    readonly EnvironmentProject[]
  >;
  registry.set(projects, [local, remote]);
  const savedPreferences: Preferences = {
    sidebarGroupsEnabled: true,
    threadListFilters: { environmentId: local.environmentId, projectKey: null },
  };
  registry.set(preferences, AsyncResult.success(savedPreferences));
  const target = () =>
    registry
      .get(mobileSidebarProjectScopesAtom)
      .get(scopedProjectKey(local.environmentId, local.id));
  expect(target()?.projectRefs).toEqual([
    { environmentId: local.environmentId, projectId: local.id },
    { environmentId: remote.environmentId, projectId: remote.id },
  ]);

  registry.set(
    preferences,
    AsyncResult.success({ ...savedPreferences, projectGroupingMode: "separate" }),
  );
  expect(target()?.projectRefs).toEqual([
    { environmentId: local.environmentId, projectId: local.id },
  ]);

  registry.set(preferences, AsyncResult.success(savedPreferences));
  registry.set(projects, [local]);
  const project = target()!;
  const sidebarGroups = [{ id: "group", name: "Talkyto" }];
  const assigned = assignSidebarProjects(
    { groups: sidebarGroups, assignments: {} },
    project.projectRefs,
    "group",
    project.key,
  );
  registry.set(
    preferences,
    AsyncResult.success({
      ...savedPreferences,
      sidebarGroups,
      sidebarGroupAssignments: assigned.assignments,
    }),
  );
  registry.set(projects, [local, remote]);
  expect(
    resolveSidebarProjectGroupId(registry.get(mobileSidebarGroupsAtom)!, [
      { environmentId: remote.environmentId, projectId: remote.id },
    ]),
  ).toBe("group");
});
