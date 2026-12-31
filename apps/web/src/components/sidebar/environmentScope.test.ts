import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import {
  projectGroupsOnEnvironment,
  resolveSidebarEnvironmentId,
  sidebarEnvironmentChoices,
  sidebarProjectOnEnvironment,
} from "./environmentScope";

const laptop = EnvironmentId.make("laptop");
const studio = EnvironmentId.make("studio");
const server = EnvironmentId.make("server");

function environment(environmentId: EnvironmentId, label: string, enabled = true) {
  return { environmentId, label, entry: { enabled } };
}

function project(
  environmentId: EnvironmentId,
  id: string,
  overrides: Partial<Project> = {},
): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/${environmentId}/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

const sharedRepository = {
  canonicalKey: "github.com/acme/api",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/api.git",
  },
};

function snapshots(projects: readonly Project[]) {
  return buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: laptop,
    resolveEnvironmentLabel: () => null,
  });
}

describe("sidebar environment choice", () => {
  const choices = sidebarEnvironmentChoices([
    environment(studio, "Studio"),
    environment(server, "Build server", false),
    environment(laptop, "Laptop"),
  ]);

  it("offers enabled environments by label", () => {
    expect(choices).toEqual([
      { environmentId: laptop, label: "Laptop" },
      { environmentId: studio, label: "Studio" },
    ]);
  });

  it.each([
    { saved: null, resolved: null, why: "nothing chosen" },
    { saved: studio, resolved: studio, why: "an enabled environment, connected or not" },
    { saved: server, resolved: null, why: "disabled" },
    { saved: "removed", resolved: null, why: "removed" },
  ])("reads $saved as $resolved: $why", ({ saved, resolved }) => {
    expect(resolveSidebarEnvironmentId(saved, choices)).toBe(resolved);
  });
});

describe("projects on the chosen environment", () => {
  const offeringChat = (offerChat: boolean) =>
    ({
      scratchWorkspaceRoot: null,
      settings: { ...DEFAULT_SERVER_SETTINGS, offerChat },
      environment: { capabilities: { offerChatSetting: true } },
    }) as unknown as EnvironmentServerConfig;
  const context = {
    serverConfigByEnvironmentId: new Map([
      [laptop, offeringChat(false)],
      [studio, offeringChat(true)],
    ]),
    connectedEnvironmentIds: new Set([laptop, studio]),
  };
  const groups = snapshots([
    project(laptop, "api-laptop", { repositoryIdentity: sharedRepository }),
    project(studio, "api-studio", { repositoryIdentity: sharedRepository }),
    project(laptop, "notes"),
    project(studio, "retired", { archivedAt: "2026-02-01T00:00:00.000Z" }),
  ]);
  const names = (environmentId: EnvironmentId | null) =>
    projectGroupsOnEnvironment(groups, environmentId, context).map((group) => group.displayName);

  it("lists the projects with an open checkout there", () => {
    expect(groups).toHaveLength(3);
    expect(names(null)).toHaveLength(3);
    expect(names(laptop)).toHaveLength(2);
    expect(names(studio)).toHaveLength(1);
    expect(names(server)).toEqual([]);
  });

  it("leaves out a scratch checkout that Chat owns there", () => {
    const scratch = snapshots([
      project(laptop, "scratch-laptop", { isScratch: true }),
      project(studio, "scratch-studio", { isScratch: true }),
    ]);
    expect(projectGroupsOnEnvironment(scratch, laptop, context)).toHaveLength(1);
    expect(projectGroupsOnEnvironment(scratch, studio, context)).toEqual([]);
  });

  it("points a project on several machines at its checkout there", () => {
    const api = groups.find((group) => group.memberProjects.length === 2)!;
    expect(sidebarProjectOnEnvironment(api, null)).toBe(api);
    expect(sidebarProjectOnEnvironment(api, studio)).toMatchObject({
      projectKey: api.projectKey,
      environmentId: studio,
      id: "api-studio",
      workspaceRoot: "/studio/api-studio",
      memberProjectRefs: [{ environmentId: studio, projectId: "api-studio" }],
    });
    // The representative wins over the environment's other checkouts.
    expect(sidebarProjectOnEnvironment(api, laptop).id).toBe("api-laptop");
  });
});
