import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assignSidebarProjects,
  assignSidebarThreads,
  assignNewThreadToFocus,
  createSidebarGroup,
  deleteSidebarGroup,
  indexSidebarGroupProjects,
  partitionSidebarGroups,
  renameSidebarGroup,
  resolveSidebarGroupFocus,
  resolveSidebarGroupStatus,
  resolveSidebarProjectGroupId,
  resolveSidebarThreadGroupId,
  SIDEBAR_UNGROUPED_ID,
  sidebarGroupsActive,
  sidebarThreadInGroup,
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

    const left = { environmentId: "env:with", id: "ref", projectId: "p" };
    const right = { environmentId: "env", id: "with:ref", projectId: "p" };
    const group = assignSidebarThreads(withGroups("devops"), [left], "devops");
    expect(resolveSidebarThreadGroupId(group, left)).toBe("devops");
    expect(resolveSidebarThreadGroupId(group, right)).toBeNull();
  });

  it("loads earlier memberships and honors a subsequent move", () => {
    const state: SidebarGroupsState = {
      ...withGroups("talkyto", "devops"),
      assignments: {
        "project:laptop:p1": "talkyto",
        "thread:laptop:mcp:t1": "devops",
      },
    };
    const delegated = { ...laptopThread, id: "mcp:t1" };
    expect(resolveSidebarThreadGroupId(state, laptopThread)).toBe("talkyto");
    expect(resolveSidebarThreadGroupId(state, delegated)).toBe("devops");
    const moved = assignSidebarThreads(state, [delegated], null);
    expect(resolveSidebarThreadGroupId(moved, delegated)).toBeNull();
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
    expect(resolveSidebarThreadGroupId(state, laptopThread)).toBeNull();
    expect(resolveSidebarThreadGroupId(state, laptopSibling)).toBe("talkyto");

    const plain = assignSidebarThreads(
      assignSidebarThreads(withGroups("devops", "talkyto"), [serverThread], "devops"),
      [serverThread],
      null,
    );
    const movedProject = assignSidebarProjects(
      plain,
      [{ environmentId: serverThread.environmentId, projectId: serverThread.projectId }],
      "talkyto",
    );
    expect(resolveSidebarThreadGroupId(movedProject, serverThread)).toBeNull();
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
    expect(resolveSidebarProjectGroupId(state, refs)).toBeNull();
  });

  it("inherits a logical project assignment when another checkout is discovered", () => {
    const local = { environmentId: laptopThread.environmentId, projectId: laptopThread.projectId };
    const remote = { environmentId: serverThread.environmentId, projectId: serverThread.projectId };
    const key = "github.com/example/talkyto";
    const assigned = assignSidebarProjects(withGroups("talkyto"), [local], "talkyto", key);
    const projectKeysByRef = indexSidebarGroupProjects([
      { key, memberProjectRefs: [local, remote] },
    ]);
    const state = { ...assigned, projectKeysByRef };
    expect(
      partitionSidebarGroups(state, [laptopThread, serverThread]).grouped.get("talkyto"),
    ).toEqual([laptopThread, serverThread]);
    expect(resolveSidebarProjectGroupId(state, [local, remote])).toBe("talkyto");
    const moved = assignSidebarProjects(state, [local], null, key);
    expect(partitionSidebarGroups(moved, [laptopThread, serverThread]).ungrouped).toEqual([
      laptopThread,
      serverThread,
    ]);
  });

  it("applies a logical project's move and deletion to a checkout on reconnect", () => {
    const local = { environmentId: laptopThread.environmentId, projectId: laptopThread.projectId };
    const remote = { environmentId: serverThread.environmentId, projectId: serverThread.projectId };
    const key = "github.com/example/talkyto";
    const assigned = assignSidebarProjects(withGroups("old", "new"), [local, remote], "old", key);
    const movedWhileOffline = assignSidebarProjects(assigned, [local], "new", key);
    const projectKeysByRef = indexSidebarGroupProjects([
      { key, memberProjectRefs: [local, remote] },
    ]);
    const reconnected = { ...movedWhileOffline, projectKeysByRef };
    expect(resolveSidebarThreadGroupId(reconnected, serverThread)).toBe("new");
    expect(
      resolveSidebarThreadGroupId(deleteSidebarGroup(reconnected, "new"), serverThread),
    ).toBeNull();
    const ungrouped = assignSidebarProjects(reconnected, [local], null, key);
    expect(resolveSidebarThreadGroupId(ungrouped, serverThread)).toBeNull();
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
    const stale = assignSidebarThreads(EMPTY, [laptopThread], "gone");
    expect(resolveSidebarThreadGroupId(stale, laptopThread)).toBeNull();
    expect(sidebarGroupsActive(true, EMPTY)).toBe(false);
    expect(sidebarGroupsActive(false, withGroups("a"))).toBe(false);
    expect(sidebarGroupsActive(true, withGroups("a"))).toBe(true);
  });

  it("rejects blank names, duplicate ids and the reserved Ungrouped id", () => {
    expect(createSidebarGroup(EMPTY, { id: "a", name: "  " })).toBe(EMPTY);
    const one = withGroups("a");
    expect(createSidebarGroup(one, { id: "a", name: "again" })).toBe(one);
    expect(createSidebarGroup(EMPTY, { id: SIDEBAR_UNGROUPED_ID, name: "Mine" })).toBe(EMPTY);
    expect(createSidebarGroup(EMPTY, { id: "b", name: " Ops " }).groups).toEqual([
      { id: "b", name: "Ops" },
    ]);
  });
});

describe("editing sidebar groups", () => {
  it("renames in place with a trimmed name and keeps membership", () => {
    const state = assignSidebarThreads(withGroups("a", "b"), [laptopThread], "b");
    const renamed = renameSidebarGroup(state, "b", "  Ops ");
    expect(renamed.groups).toEqual([
      { id: "a", name: "a" },
      { id: "b", name: "Ops" },
    ]);
    expect(resolveSidebarThreadGroupId(renamed, laptopThread)).toBe("b");
    expect(renameSidebarGroup(state, "b", "   ")).toBe(state);
    expect(renameSidebarGroup(state, "missing", "Ops")).toBe(state);
    expect(renameSidebarGroup(state, "b", "b")).toBe(state);
  });
});

describe("focusing a sidebar group", () => {
  const state = assignSidebarThreads(withGroups("a", "b"), [laptopThread], "a");

  it("keeps a focus only while groups are active and the group exists", () => {
    expect(resolveSidebarGroupFocus(state, "a")).toBe("a");
    expect(resolveSidebarGroupFocus(state, SIDEBAR_UNGROUPED_ID)).toBe(SIDEBAR_UNGROUPED_ID);
    expect(resolveSidebarGroupFocus(state, null)).toBeNull();
    expect(resolveSidebarGroupFocus(deleteSidebarGroup(state, "a"), "a")).toBeNull();
    // Off, or with no groups left, the list has no groups to focus.
    expect(resolveSidebarGroupFocus(null, "a")).toBeNull();
    expect(resolveSidebarGroupFocus(null, SIDEBAR_UNGROUPED_ID)).toBeNull();
  });

  it("records the focus captured when the user created a thread, once", () => {
    const fresh = { environmentId: "laptop", id: "t9", projectId: "p1" };
    const joined = assignNewThreadToFocus(state, true, "a", fresh);
    expect(resolveSidebarThreadGroupId(joined, fresh)).toBe("a");
    // An explicit assignment already made (a retried submit, a later move) stays.
    expect(assignNewThreadToFocus(joined, true, "b", fresh)).toBe(joined);
    const moved = assignSidebarThreads(state, [fresh], "b");
    expect(assignNewThreadToFocus(moved, true, "a", fresh)).toBe(moved);
    // Already a member through its project: nothing to record.
    const p1InA = assignSidebarProjects(state, [{ environmentId: "laptop", projectId: "p1" }], "a");
    expect(assignNewThreadToFocus(p1InA, true, "a", fresh)).toBe(p1InA);
    // No focus, a deleted group, or groups off leave it alone.
    expect(assignNewThreadToFocus(state, true, null, fresh)).toBe(state);
    expect(assignNewThreadToFocus(state, true, "gone", fresh)).toBe(state);
    expect(assignNewThreadToFocus(state, false, "a", fresh)).toBe(state);
  });

  it("keeps a thread created under Ungrouped focus out of its project's group", () => {
    const fresh = { environmentId: "laptop", id: "t9", projectId: "p1" };
    expect(
      resolveSidebarThreadGroupId(
        assignNewThreadToFocus(state, true, SIDEBAR_UNGROUPED_ID, fresh),
        fresh,
      ),
    ).toBeNull();
    // Its project is in a group, as is a fork of an explicitly Ungrouped thread there.
    const p1InA = assignSidebarThreads(
      assignSidebarProjects(state, [{ environmentId: "laptop", projectId: "p1" }], "a"),
      [laptopThread],
      null,
    );
    const kept = assignNewThreadToFocus(p1InA, true, SIDEBAR_UNGROUPED_ID, fresh);
    expect(resolveSidebarThreadGroupId(kept, fresh)).toBeNull();
    expect(resolveSidebarThreadGroupId(kept, laptopSibling)).toBe("a");
    // A checkout found after its logical project joined a group inherits it only through the
    // sidebar's project index, which a submit does not have.
    const desk = { environmentId: "desk", id: "t10", projectId: "p2" };
    const logicalInA = assignSidebarProjects(
      state,
      [{ environmentId: "laptop", projectId: "p1" }],
      "a",
      "repo",
    );
    const recorded = assignNewThreadToFocus(logicalInA, true, SIDEBAR_UNGROUPED_ID, desk);
    const projectKeysByRef = indexSidebarGroupProjects([
      {
        key: "repo",
        memberProjectRefs: [
          { environmentId: "laptop", projectId: "p1" },
          { environmentId: "desk", projectId: "p2" },
        ],
      },
    ]);
    expect(resolveSidebarThreadGroupId({ ...recorded, projectKeysByRef }, desk)).toBeNull();
  });

  it("matches a thread to its group, or to Ungrouped when it has none", () => {
    expect(sidebarThreadInGroup(state, laptopThread, "a")).toBe(true);
    expect(sidebarThreadInGroup(state, laptopThread, "b")).toBe(false);
    expect(sidebarThreadInGroup(state, laptopThread, SIDEBAR_UNGROUPED_ID)).toBe(false);
    expect(sidebarThreadInGroup(state, serverThread, SIDEBAR_UNGROUPED_ID)).toBe(true);
  });
});

describe("deleting a sidebar group", () => {
  const p1 = { environmentId: "laptop", projectId: "p1" };

  it("puts its members in Ungrouped without moving them into another group", () => {
    let state = assignSidebarProjects(withGroups("talkyto", "devops"), [p1], "talkyto");
    state = assignSidebarThreads(state, [laptopThread, serverThread], "devops");
    const deleted = deleteSidebarGroup(state, "devops");
    expect(deleted.groups.map((group) => group.id)).toEqual(["talkyto"]);
    // Its project is in talkyto, so the thread is held in Ungrouped explicitly.
    expect(resolveSidebarThreadGroupId(deleted, laptopThread)).toBeNull();
    expect(resolveSidebarThreadGroupId(deleted, serverThread)).toBeNull();
    expect(resolveSidebarThreadGroupId(deleted, laptopSibling)).toBe("talkyto");
  });

  it("drops project membership and keeps a detached thread Ungrouped on reconnect", () => {
    const detached = { environmentId: "elsewhere", id: "tx", projectId: "px" };
    const state = assignSidebarThreads(
      assignSidebarProjects(withGroups("talkyto", "ops"), [p1], "talkyto", "repo"),
      [detached],
      "talkyto",
    );
    const deleted = deleteSidebarGroup(state, "talkyto");
    expect(resolveSidebarThreadGroupId(deleted, laptopThread)).toBeNull();
    const ref = { environmentId: detached.environmentId, projectId: detached.projectId };
    const projectKeysByRef = indexSidebarGroupProjects([{ key: "repo", memberProjectRefs: [ref] }]);
    expect(resolveSidebarProjectGroupId({ ...deleted, projectKeysByRef }, [ref])).toBeNull();
    expect(
      resolveSidebarThreadGroupId(assignSidebarProjects(deleted, [ref], "ops"), detached),
    ).toBeNull();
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
    expect(
      resolveSidebarGroupStatus([{ ...idle, runtime: { ...running.runtime, status: "queued" } }]),
    ).toBeNull();
    expect(resolveSidebarGroupStatus([idle, running])).toBe("running");
    expect(resolveSidebarGroupStatus([running, { ...idle, hasPendingApprovals: true }])).toBe(
      "action",
    );
    expect(resolveSidebarGroupStatus([{ ...idle, hasPendingUserInput: true }])).toBe("action");
    expect(resolveSidebarGroupStatus([{ ...idle, pendingGuestMessageCount: 1 }])).toBe("action");
  });
});
