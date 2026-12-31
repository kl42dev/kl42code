import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveSkillsLaunch,
  resolveSkillsPins,
  summarizeSkillsDefaults,
  validateSkillsPinEdit,
  type SkillsHeldState,
  type SkillsLaunchContext,
} from "./skillsManager.ts";

const environmentId = EnvironmentId.make("host");
const other = EnvironmentId.make("linked");
const projectId = ProjectId.make("project");
const scratchId = ProjectId.make("chat");
const threadId = ThreadId.make("thread");
const claude = ProviderDriverKind.make("claudeAgent");
const omlx = ProviderDriverKind.make("omlx");
const instance = ProviderInstanceId.make("claude");
const launch: SkillsLaunchContext = {
  environmentId,
  savedThreadId: threadId,
  draftProjectId: null,
  isScratch: false,
};
const project = { environmentId, projectId, workspaceRoot: "/project" };
const thread = {
  environmentId,
  threadId,
  projectId,
  worktreePath: "/worktree",
  providerInstanceId: instance,
};
const held: SkillsHeldState = {
  projects: [
    project,
    { environmentId, projectId: scratchId, workspaceRoot: "/chat", isScratch: true },
  ],
  thread,
};

describe("Skills launch resolution", () => {
  it("uses a saved thread as inventory authority and keeps its registered project for writes", () => {
    const result = resolveSkillsLaunch(launch, held);
    expect(result.inventoryTarget).toEqual({ kind: "thread", threadId });
    expect(result.project).toBe(project);
    expect(result.cwd).toBe("/worktree");
    expect(result.checkout).toBe("worktree");
  });

  it("never borrows held refs from another environment, even with identical entity IDs", () => {
    expect(resolveSkillsLaunch({ ...launch, environmentId: other }, held)).toMatchObject({
      kind: "unresolved",
      inventoryTarget: null,
      thread: null,
      project: null,
    });
  });

  it("resolves a project draft, group selection, saved scratch and Chat draft", () => {
    const draft = { ...launch, savedThreadId: null };
    expect(resolveSkillsLaunch({ ...draft, draftProjectId: projectId }, held)).toMatchObject({
      kind: "project",
      inventoryTarget: { kind: "project", projectId },
      thread: null,
    });
    expect(resolveSkillsLaunch(draft, { ...held, groupProjectIds: [projectId] })).toMatchObject({
      kind: "group",
      inventoryTarget: null,
    });
    expect(
      resolveSkillsLaunch(
        { ...launch, isScratch: true },
        { ...held, thread: { ...thread, projectId: scratchId } },
      ),
    ).toMatchObject({
      kind: "scratch",
      inventoryTarget: { kind: "thread", threadId },
      project: null,
      cwd: null,
    });
    expect(resolveSkillsLaunch({ ...draft, isScratch: true }, held)).toMatchObject({
      kind: "scratch",
      inventoryTarget: { kind: "environment" },
      thread: null,
      project: null,
    });
  });
});

describe("Skills configured pins", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    activePromptsEnabled: false,
    defaultActivePromptSkills: ["environment"],
    projectSettingsOverrides: {
      [projectId]: {
        defaultActivePromptSkills: ["project-wide"],
        activePromptSkillsByDriver: { [claude]: [], [omlx]: ["omlx-only"] },
      },
    },
  };

  it("separates checkout pins from automatic instructions for counts and edits", () => {
    const checkout = {
      state: "ready" as const,
      activePrompts: ["review"],
      instructions: ["rules"],
      skills: ["review"],
    };
    const enabled = { ...settings, activePromptsEnabled: true };
    expect(resolveSkillsPins(enabled, scratchId, claude, undefined, checkout)).toMatchObject({
      source: "project",
      fromCheckout: true,
      configured: ["review"],
      effective: ["review", "rules"],
      automatic: ["rules"],
    });
    expect(resolveSkillsPins(enabled, scratchId, claude, [], checkout).effective).toEqual([]);
    expect(resolveSkillsPins(enabled, projectId, omlx, ["Rules"], checkout).effective).toEqual([
      "Rules",
    ]);
    expect(resolveSkillsPins(settings, scratchId, claude, undefined, checkout).effective).toEqual(
      [],
    );
  });

  it.each([
    "stale",
    "missing",
    "invalid",
    "conflict",
    "unavailable",
    "declaration-invalid",
  ] as const)("marks %s checkout prompts unavailable without hiding independent pins", (status) => {
    const checkout = {
      state: "ready" as const,
      status,
      activePrompts: ["review"],
      instructions: [],
      skills: [],
      unavailablePromptNames: ["review"],
    };
    const enabled = { ...settings, activePromptsEnabled: true };
    expect(resolveSkillsPins(enabled, scratchId, claude, undefined, checkout)).toMatchObject({
      effective: [],
      unavailable: true,
      checkoutStatus: status,
    });
    expect(
      resolveSkillsPins(enabled, scratchId, claude, ["one", "review"], checkout).effective,
    ).toEqual(["one"]);
  });

  it("does not mark delivered or cleared pins unavailable when a worktree is missing", () => {
    const checkout = {
      state: "ready" as const,
      status: "unavailable" as const,
      checkoutState: "worktree-missing" as const,
      instructions: [],
      skills: [],
    };
    const enabled = { ...settings, activePromptsEnabled: true };
    const delivered = resolveSkillsPins(enabled, scratchId, claude, ["one"], checkout);
    expect(delivered.effective).toEqual(["one"]);
    expect(delivered.unavailable).toBeUndefined();
    const cleared = resolveSkillsPins(enabled, scratchId, claude, [], checkout);
    expect(cleared.effective).toEqual([]);
    expect(cleared.unavailable).toBeUndefined();
  });

  it("keeps Claude's explicit Off distinct from oMLX and from the project-wide count", () => {
    expect(resolveSkillsPins(settings, projectId, claude)).toMatchObject({
      source: "driver",
      configured: [],
      effective: [],
    });
    expect(resolveSkillsPins(settings, projectId, omlx)).toMatchObject({
      source: "driver",
      configured: ["omlx-only"],
      effective: [],
    });
    expect(summarizeSkillsDefaults(settings, [projectId, scratchId])).toEqual({
      kind: "mixed",
      paused: true,
    });
    expect(summarizeSkillsDefaults(settings, [projectId])).toEqual({
      kind: "count",
      count: 1,
      paused: true,
    });
    expect(summarizeSkillsDefaults({ ...settings, defaultActivePromptSkills: [] })).toEqual({
      kind: "off",
      paused: true,
    });
  });

  it("preserves lenient lists and permits only a legal ordered reduction or Reset when paused or repairing", () => {
    const old = ["ok", "old\u0000", "last"];
    expect(validateSkillsPinEdit(old, old, false)).toBe("invalid-pins");
    expect(validateSkillsPinEdit(old, ["last", "ok"], false)).toBe("reduce-pins");
    expect(validateSkillsPinEdit(old, ["ok", "last"], false)).toBeNull();
    expect(validateSkillsPinEdit(old, null, true)).toBeNull();
    expect(validateSkillsPinEdit(["ok"], ["new"], true)).toBe("paused-add");
    expect(validateSkillsPinEdit(["one", "two", "one"], ["one", "one"], true)).toBeNull();
  });
});
