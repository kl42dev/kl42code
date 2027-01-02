import { inTeamScope, resolveTeamScope } from "@t3tools/client-runtime/state/team-scope";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import {
  snoozedSidebarProjects,
  projectGroupsOnEnvironment,
  sidebarProjectOnEnvironment,
} from "./environmentScope";

const laptop = EnvironmentId.make("laptop");
const studio = EnvironmentId.make("studio");
const server = EnvironmentId.make("server");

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

it("lists only snoozed checkouts in the current team and environment until expiry", () => {
  const now = "2026-02-01T10:00:00.000Z";
  const until = "2026-02-01T10:00:10.000Z";
  const projects = [
    project(laptop, "local", { repositoryIdentity: sharedRepository, snoozedUntil: undefined }),
    project(studio, "team", { repositoryIdentity: sharedRepository, snoozedUntil: until }),
  ];
  const scoped = (id: string | null) =>
    snapshots(
      inTeamScope(
        resolveTeamScope(
          {
            teams: [
              { id: "work", label: "Work", onDevice: true, environmentIds: new Set([studio]) },
            ],
            shares: new Map([[studio, "work"]]),
            status: "confirmed",
          },
          id,
        ),
        projects,
      ),
    );
  const shelf = (
    groups: ReturnType<typeof snapshots>,
    environmentId: EnvironmentId | null,
    at = now,
  ) => snoozedSidebarProjects(groups, { environmentId, now: at, groups: null, focusedId: null });
  expect(sidebarProjectOnEnvironment(snapshots(projects)[0]!, laptop).snoozedUntil).toBeNull();
  expect(shelf(scoped(null), null)).toHaveLength(0);
  expect(shelf(scoped("work"), null)).toHaveLength(1);
  expect(shelf(snapshots(projects), laptop)).toHaveLength(0);
  expect(shelf(snapshots(projects), null)).toHaveLength(1);
  expect(shelf(scoped("work"), studio, until)).toHaveLength(0);
});
