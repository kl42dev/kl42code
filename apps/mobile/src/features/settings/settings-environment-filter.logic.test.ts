import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  reduceSettingsScope,
  settingsProjectMembers,
  settingsProjectSelectionFor,
  toggleSettingsEnvironment,
  type SettingsScopeSelection,
} from "./settings-environment-filter.logic";

describe("settings selection across disconnected environments", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const c = EnvironmentId.make("c");
  const d = EnvironmentId.make("d");
  const all = [a, b, c, d].map((environmentId) => ({ environmentId }));
  const connected = all.filter((entry) => entry.environmentId !== b);

  it.each([
    {
      name: "keeps offline environments selected from All",
      selected: null,
      toggles: [c],
      expected: [a, b, d],
    },
    {
      name: "keeps offline environments deselected after toggling off and on",
      selected: new Set([a, c, d]),
      toggles: [c, c],
      expected: [a, c, d],
    },
    {
      name: "ignores toggles of offline environments",
      selected: new Set([a]),
      toggles: [b],
      expected: [a],
    },
    {
      name: "returns to All when every known environment is selected",
      selected: new Set([a, b, d]),
      toggles: [c],
      expected: null,
    },
  ])("$name", ({ selected, toggles, expected }) => {
    let next: ReadonlySet<EnvironmentId> | null = selected;
    for (const id of toggles) {
      next = toggleSettingsEnvironment(next, connected, id, all);
    }
    expect(next).toEqual(expected === null ? null : new Set(expected));
  });
});

describe("the Settings scope for a thread's project", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const project = ProjectId.make("project");
  const member = (environmentId: EnvironmentId, id = project) => ({
    project: { environmentId, id, title: "T3 Code" },
  });
  const sibling = ProjectId.make("sibling");
  // Two same-named projects; the grouped one has two checkouts on the laptop and one on the server.
  const groups = [
    {
      key: "grouped",
      members: [member(laptop), member(laptop, sibling), member(server, ProjectId.make("other"))],
    },
    { key: "separate", members: [member(server)] },
  ];

  it.each([
    {
      name: "a grouped checkout",
      ref: { environmentId: laptop, projectId: project },
      key: "grouped",
      environmentId: laptop,
    },
    {
      name: "its sibling checkout on the same machine",
      ref: { environmentId: laptop, projectId: sibling },
      key: "grouped",
      environmentId: laptop,
    },
    {
      name: "a grouped checkout elsewhere",
      ref: { environmentId: server, projectId: ProjectId.make("other") },
      key: "grouped",
      environmentId: server,
    },
    {
      name: "a same-named project on another machine",
      ref: { environmentId: server, projectId: project },
      key: "separate",
      environmentId: server,
    },
  ])("selects the owning project, machine and checkout: $name", ({ ref, key, environmentId }) => {
    const selection = settingsProjectSelectionFor(groups, ref);
    expect(selection).toEqual({ projectKey: key, environmentId, checkout: ref });
    // The landing shows that one checkout, not every checkout of the project on its machine.
    const group = groups.find((candidate) => candidate.key === key);
    expect(settingsProjectMembers(group, selection!.checkout)).toEqual([
      member(ref.environmentId, ref.projectId),
    ]);
  });

  it("selects nothing for a project this client does not know", () => {
    expect(
      settingsProjectSelectionFor(groups, {
        environmentId: laptop,
        projectId: ProjectId.make("gone"),
      }),
    ).toBeNull();
  });
});

describe("Settings scope changes", () => {
  const laptop = EnvironmentId.make("laptop");
  const server = EnvironmentId.make("server");
  const checkout = { environmentId: laptop, projectId: ProjectId.make("project") };
  const scoped: SettingsScopeSelection = reduceSettingsScope(
    { selectedIds: null, selectedProjectKey: null, selectedCheckout: null },
    { type: "checkout", projectKey: "grouped", checkout },
  );

  it("opens one checkout on its machine", () => {
    expect(scoped).toEqual({
      selectedIds: new Set([laptop]),
      selectedProjectKey: "grouped",
      selectedCheckout: checkout,
    });
  });

  it.each([
    { name: "choosing another project", action: { type: "project", projectKey: "other" } },
    { name: "choosing all projects", action: { type: "project", projectKey: null } },
    { name: "choosing the same project again", action: { type: "project", projectKey: "grouped" } },
    { name: "choosing all environments", action: { type: "environments", update: null } },
    {
      name: "toggling an environment",
      action: {
        type: "environments",
        update: (current: ReadonlySet<EnvironmentId> | null) =>
          new Set([...(current ?? []), server]),
      },
    },
  ] as const)("$name leaves the checkout", ({ action }) => {
    expect(reduceSettingsScope(scoped, action).selectedCheckout).toBeNull();
  });

  it("leaves a checkout that no longer exists unavailable instead of widening it", () => {
    expect(settingsProjectMembers({ members: [] }, checkout)).toEqual([]);
    expect(settingsProjectMembers(undefined, checkout)).toEqual([]);
  });

  it("forgets the whole selection when Settings closes", () => {
    expect(reduceSettingsScope(scoped, { type: "reset" })).toEqual({
      selectedIds: null,
      selectedProjectKey: null,
      selectedCheckout: null,
    });
  });
});
