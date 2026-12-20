import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  groupTeamHostThreads,
  teamHostListItems,
  teamHostRowLabel,
  showTeamHostsInCode,
} from "./teamHostProjects";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-19T12:${String(minute).padStart(2, "0")}:00.000Z`);

function project(id: string, title: string): OrchestrationProjectShell {
  return {
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function thread(
  id: string,
  projectId: string,
  minute: number,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make(projectId),
    title: id,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: at(minute),
    updatedAt: at(minute),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    pinnedAt: null,
    deletedAt: null,
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  };
}

function snapshot(
  projects: ReadonlyArray<OrchestrationProjectShell>,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellSnapshot {
  return { schemaVersion: 2, snapshotSequence: 1, projects, threads, archivedThreads: [] };
}

describe("groupTeamHostThreads", () => {
  it("groups unarchived threads under their project, newest project and thread first", () => {
    const groups = groupTeamHostThreads(
      snapshot(
        [project("api", "API"), project("web", "Web"), project("empty", "Empty")],
        [
          thread("api-old", "api", 1),
          thread("web-new", "web", 9),
          thread("api-new", "api", 5),
          thread("orphan", "gone", 3),
          thread("archived", "web", 10, { archivedAt: at(11) }),
          thread("deleted", "web", 12, { deletedAt: at(13) }),
          thread("child", "api", 4, {
            lineage: {
              rootThreadId: ThreadId.make("api-new"),
              parentThreadId: ThreadId.make("api-new"),
              relationshipToParent: "subagent",
            },
          }),
        ],
      ),
    );
    expect(
      groups.map((group) => [group.key, group.title, group.threads.map((row) => row.id)]),
    ).toEqual([
      ["project:web", "Web", ["web-new"]],
      ["project:api", "API", ["api-new", "child", "api-old"]],
      ["project:gone", null, ["orphan"]],
    ]);
  });
});

describe("teamHostListItems", () => {
  const groups = groupTeamHostThreads(
    snapshot(
      [project("api", "API"), project("web", "Web")],
      [
        thread("api-1", "api", 1),
        thread("api-2", "api", 2),
        thread("api-3", "api", 3),
        thread("web-1", "web", 0),
      ],
    ),
  );

  it("caps each project in the overview and counts the threads it hides", () => {
    expect(
      teamHostListItems(groups, { projectId: null, perProject: 2 }).map((item) =>
        item.type === "thread"
          ? item.thread.id
          : item.type === "more"
            ? `${item.key}+${item.hidden}`
            : `${item.key}=${item.total}`,
      ),
    ).toEqual(["project:api=3", "api-3", "api-2", "more:project:api+1", "project:web=1", "web-1"]);
  });

  it("lists every thread of a selected project and nothing else", () => {
    expect(
      teamHostListItems(groups, { projectId: "project:api", perProject: 1 }).map((item) =>
        item.type === "thread" ? item.thread.id : item.key,
      ),
    ).toEqual(["api-3", "api-2", "api-1"]);
    expect(teamHostListItems(groups, { projectId: "project:missing", perProject: 1 })).toEqual([]);
  });
});

it("shows team servers instead of the empty Code list only in the unfiltered server scope", () => {
  const home = { isChatMode: false, environmentId: null, projectKey: null, searchQuery: "  " };
  expect(showTeamHostsInCode(home, 1)).toBe(true);
  expect(showTeamHostsInCode(home, 0)).toBe(false);
  for (const filter of [
    { isChatMode: true },
    { environmentId: "env" },
    { projectKey: "project" },
    { searchQuery: "query" },
  ]) {
    expect(showTeamHostsInCode({ ...home, ...filter }, 1)).toBe(false);
  }
});

it("names a team server by its route, falling back to its approved host name", () => {
  const row = { label: "env-01HXYZ", origin: null, origins: ["https://studio.example.net:3773/"] };
  expect(teamHostRowLabel({ ...row, label: "Studio", origin: "https://studio.example.net" })).toBe(
    "Studio",
  );
  expect(teamHostRowLabel(row)).toBe("studio.example.net");
  expect(teamHostRowLabel({ ...row, label: "  ", origin: "https://studio.example.net" })).toBe(
    "studio.example.net",
  );
  expect(teamHostRowLabel({ ...row, origins: ["https://studio.example.net.../"] })).toBe(
    "studio.example.net",
  );
  expect(teamHostRowLabel({ ...row, origins: ["https://user:pw@studio.example.net./x?y"] })).toBe(
    "studio.example.net",
  );
  expect(teamHostRowLabel({ ...row, origins: ["not a url", "javascript:alert(1)"] })).toBe(
    "env-01HXYZ",
  );
  expect(teamHostRowLabel({ ...row, origins: [] })).toBe("env-01HXYZ");
});
