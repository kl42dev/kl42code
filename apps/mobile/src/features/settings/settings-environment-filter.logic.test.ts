import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  settingsProjectSelectionFor,
  toggleSettingsEnvironment,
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
  // Two same-named projects; the grouped one has checkouts on both machines.
  const groups = [
    { key: "grouped", members: [member(laptop), member(server, ProjectId.make("other"))] },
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
  ])("selects the owning project and machine: $name", ({ ref, key, environmentId }) => {
    expect(settingsProjectSelectionFor(groups, ref)).toEqual({ projectKey: key, environmentId });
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
