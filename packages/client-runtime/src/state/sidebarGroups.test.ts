import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  SIDEBAR_GROUP_UNGROUPED,
  assignSidebarProjects,
  assignSidebarThreads,
  createSidebarGroup,
  deleteSidebarGroup,
  partitionSidebarGroups,
  resolveSidebarGroupStatus,
  resolveSidebarProjectGroupId,
  resolveSidebarThreadGroupId,
  sidebarGroupAccessibleName,
  sidebarGroupThreadKey,
  sidebarGroupsActive,
  type SidebarGroupsState,
} from "./sidebarGroups.ts";

const EMPTY: SidebarGroupsState = { groups: [], assignments: {} };
const withGroups = (...names: string[]) =>
  names.reduce((state, name) => createSidebarGroup(state, { id: name, name }), EMPTY);

// Same project and thread ids on two machines: only the environment tells them apart.
const laptopThread = { environmentId: "laptop", id: "t1", projectId: "p1" };
const serverThread = { environmentId: "server", id: "t1", projectId: "p1" };
const laptopSibling = { environmentId: "laptop", id: "t2", projectId: "p1" };

describe("sidebar group membership", () => {
  it("keys membership by environment so colliding ids stay separate", () => {
    const state = assignSidebarProjects(
      withGroups("talkyto"),
      [{ environmentId: "laptop", projectId: "p1" }],
      "talkyto",
    );
    expect(resolveSidebarThreadGroupId(state, laptopThread)).toBe("talkyto");
    expect(resolveSidebarThreadGroupId(state, serverThread)).toBeNull();

    const threadOnly = assignSidebarThreads(withGroups("devops"), [serverThread], "devops");
    expect(resolveSidebarThreadGroupId(threadOnly, serverThread)).toBe("devops");
    expect(resolveSidebarThreadGroupId(threadOnly, laptopThread)).toBeNull();
  });

  it("includes current and future project threads, and an explicit thread assignment wins", () => {
    let state = assignSidebarProjects(
      withGroups("talkyto", "devops"),
      [{ environmentId: "laptop", projectId: "p1" }],
      "talkyto",
    );
    state = assignSidebarThreads(state, [laptopThread], "devops");
    expect(resolveSidebarThreadGroupId(state, laptopThread)).toBe("devops");
    // A thread created later in the project inherits.
    expect(resolveSidebarThreadGroupId(state, laptopSibling)).toBe("talkyto");
  });

  it("keeps an explicitly Ungrouped thread out of its project's group", () => {
    let state = assignSidebarProjects(
      withGroups("talkyto"),
      [{ environmentId: "laptop", projectId: "p1" }],
      "talkyto",
    );
    state = assignSidebarThreads(state, [laptopThread], null);
    expect(state.assignments[sidebarGroupThreadKey(laptopThread)]).toBe(SIDEBAR_GROUP_UNGROUPED);
    expect(resolveSidebarThreadGroupId(state, laptopThread)).toBeNull();
    expect(resolveSidebarThreadGroupId(state, laptopSibling)).toBe("talkyto");

    // Ungrouping a thread whose project has no group leaves no entry behind.
    const plain = assignSidebarThreads(
      assignSidebarThreads(withGroups("devops"), [serverThread], "devops"),
      [serverThread],
      null,
    );
    expect(plain.assignments).toEqual({});
  });

  it("assigns every checkout of a combined project and reads a shared group only when all agree", () => {
    const refs = [
      { environmentId: "laptop", projectId: "p1" },
      { environmentId: "server", projectId: "p9" },
    ];
    let state = assignSidebarProjects(withGroups("talkyto", "other"), refs, "talkyto");
    expect(resolveSidebarProjectGroupId(state, refs)).toBe("talkyto");
    state = assignSidebarProjects(state, [refs[1]!], "other");
    expect(resolveSidebarProjectGroupId(state, refs)).toBeUndefined();
    state = assignSidebarProjects(state, refs, null);
    expect(state.assignments).toEqual({});
    expect(resolveSidebarProjectGroupId(state, refs)).toBeNull();
  });

  it("partitions in input order and renders each thread once", () => {
    const state = assignSidebarThreads(
      assignSidebarProjects(
        withGroups("talkyto", "devops"),
        [{ environmentId: "laptop", projectId: "p1" }],
        "talkyto",
      ),
      [serverThread],
      "devops",
    );
    const other = { environmentId: "laptop", id: "t3", projectId: "p2" };
    const { grouped, ungrouped } = partitionSidebarGroups(state, [
      laptopSibling,
      serverThread,
      other,
      laptopThread,
    ]);
    expect(grouped.get("talkyto")).toEqual([laptopSibling, laptopThread]);
    expect(grouped.get("devops")).toEqual([serverThread]);
    expect(ungrouped).toEqual([other]);
  });

  it("ignores assignments to a missing group, and is inactive without groups or when off", () => {
    const stale: SidebarGroupsState = {
      groups: [],
      assignments: { [sidebarGroupThreadKey(laptopThread)]: "gone" },
    };
    expect(resolveSidebarThreadGroupId(stale, laptopThread)).toBeNull();
    expect(sidebarGroupsActive(true, EMPTY)).toBe(false);
    expect(sidebarGroupsActive(false, withGroups("a"))).toBe(false);
    expect(sidebarGroupsActive(true, withGroups("a"))).toBe(true);
  });

  it("rejects blank names and duplicate ids", () => {
    expect(createSidebarGroup(EMPTY, { id: "a", name: "  " })).toBe(EMPTY);
    const one = withGroups("a");
    expect(createSidebarGroup(one, { id: "a", name: "again" })).toBe(one);
    expect(createSidebarGroup(EMPTY, { id: "b", name: " Ops " }).groups).toEqual([
      { id: "b", name: "Ops" },
    ]);
  });
});

describe("deleting a sidebar group", () => {
  const p1 = { environmentId: "laptop", projectId: "p1" };

  it("puts its members in Ungrouped without moving them into another group", () => {
    let state = assignSidebarProjects(withGroups("talkyto", "devops"), [p1], "talkyto");
    state = assignSidebarThreads(state, [laptopThread, serverThread], "devops");
    const threadProjects = new Map([
      [sidebarGroupThreadKey(laptopThread), p1],
      [sidebarGroupThreadKey(serverThread), { environmentId: "server", projectId: "p1" }],
    ]);
    const deleted = deleteSidebarGroup(state, "devops", threadProjects);
    expect(deleted.groups.map((group) => group.id)).toEqual(["talkyto"]);
    // Its project is in talkyto, so the thread is held in Ungrouped explicitly.
    expect(resolveSidebarThreadGroupId(deleted, laptopThread)).toBeNull();
    // No other group would claim this one, so its entry is dropped.
    expect(deleted.assignments[sidebarGroupThreadKey(serverThread)]).toBeUndefined();
    expect(resolveSidebarThreadGroupId(deleted, laptopSibling)).toBe("talkyto");
  });

  it("drops project membership and makes unknown threads explicitly Ungrouped", () => {
    const state = assignSidebarThreads(
      assignSidebarProjects(withGroups("talkyto"), [p1], "talkyto"),
      [{ environmentId: "elsewhere", id: "tx", projectId: "px" }],
      "talkyto",
    );
    const deleted = deleteSidebarGroup(state, "talkyto", new Map());
    expect(deleted).toEqual({
      groups: [],
      assignments: { "thread:elsewhere:tx": SIDEBAR_GROUP_UNGROUPED },
    });
    expect(resolveSidebarThreadGroupId(deleted, laptopThread)).toBeNull();
  });
});

describe("sidebar group status", () => {
  const idle = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
  } as const;
  const running = {
    ...idle,
    runtime: {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-11-19T00:00:00.000Z",
    },
  };

  it("prefers a needed action over a running agent and stays quiet when idle", () => {
    expect(resolveSidebarGroupStatus([idle, idle])).toBeNull();
    expect(resolveSidebarGroupStatus([idle, running])).toBe("running");
    expect(resolveSidebarGroupStatus([running, { ...idle, hasPendingApprovals: true }])).toBe(
      "action",
    );
    expect(resolveSidebarGroupStatus([{ ...idle, hasPendingUserInput: true }])).toBe("action");
    expect(resolveSidebarGroupStatus([{ ...idle, pendingGuestMessageCount: 1 }])).toBe("action");
  });

  it("names the status in words while collapsed", () => {
    expect(
      sidebarGroupAccessibleName({
        name: "Ops",
        collapsed: true,
        threadCount: 1,
        status: "action",
      }),
    ).toBe("Ops group, 1 thread, needs your action");
    expect(
      sidebarGroupAccessibleName({
        name: "Ops",
        collapsed: true,
        threadCount: 2,
        status: "running",
      }),
    ).toBe("Ops group, 2 threads, agent running");
    expect(
      sidebarGroupAccessibleName({ name: "Ops", collapsed: false, threadCount: 2, status: null }),
    ).toBe("Ops group");
  });
});
