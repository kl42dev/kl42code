import {
  ActivePromptSkillNames,
  activePromptSkillKey,
  resolveEffectiveActivePromptSkills,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
  type SkillInventoryTarget,
  type ThreadId,
} from "@t3tools/contracts";
import type { LibraryCheckoutLockStatus, LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
import * as Schema from "effect/Schema";
import { isScratchProject } from "./state/projects.ts";

export type SkillsTab = "thread" | "project" | "environment" | "library" | "connect";
export interface SkillsLaunchContext {
  readonly environmentId: EnvironmentId;
  readonly savedThreadId: ThreadId | null;
  readonly draftProjectId: ProjectId | null;
  readonly isScratch: boolean;
  readonly requestedTab?: SkillsTab;
  readonly requestedDriver?: ProviderDriverKind;
  readonly packageTools?: boolean;
}

export interface SkillsHeldProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title?: string;
  readonly isScratch?: true;
}

export interface SkillsHeldThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly activePromptSkills?: readonly string[] | undefined;
}

export interface SkillsHeldState {
  readonly projects: readonly SkillsHeldProject[];
  readonly thread?: SkillsHeldThread | null;
  readonly draftInstanceId?: ProviderInstanceId;
  readonly groupProjectIds?: readonly ProjectId[];
  readonly scratchWorkspaceRoot?: string;
}

export interface SkillsResolvedLaunch {
  readonly kind: "thread" | "project" | "scratch" | "environment" | "group" | "unresolved";
  readonly thread: SkillsHeldThread | null;
  readonly project: SkillsHeldProject | null;
  readonly choices: readonly SkillsHeldProject[];
  readonly inventoryTarget: SkillInventoryTarget | null;
  readonly cwd: string | null;
  readonly checkout: "registered" | "worktree" | null;
  readonly instanceId: ProviderInstanceId | undefined;
}

export function resolveSkillsLaunch(
  context: SkillsLaunchContext,
  held: SkillsHeldState,
): SkillsResolvedLaunch {
  const { environmentId, savedThreadId, draftProjectId } = context;
  const choices = held.groupProjectIds
    ? held.projects.filter(
        (project) =>
          project.environmentId === environmentId &&
          held.groupProjectIds?.includes(project.projectId) &&
          !isScratchProject(project, held.scratchWorkspaceRoot),
      )
    : [];
  const empty = {
    thread: null,
    project: null,
    choices,
    inventoryTarget: null,
    cwd: null,
    checkout: null,
    instanceId: held.draftInstanceId,
  };
  if (savedThreadId !== null) {
    const thread = held.thread;
    const project = held.projects.find(
      (entry) => entry.environmentId === environmentId && entry.projectId === thread?.projectId,
    );
    if (
      !thread ||
      thread.threadId !== savedThreadId ||
      thread.environmentId !== environmentId ||
      !project
    ) {
      return { ...empty, kind: "unresolved" };
    }
    const target = { kind: "thread", threadId: savedThreadId } as const;
    if (isScratchProject(project, held.scratchWorkspaceRoot)) {
      return {
        ...empty,
        kind: "scratch",
        thread,
        inventoryTarget: target,
        instanceId: thread.providerInstanceId,
      };
    }
    return {
      kind: "thread",
      thread,
      project,
      choices,
      inventoryTarget: target,
      cwd: thread.worktreePath ?? project.workspaceRoot,
      checkout: thread.worktreePath === null ? "registered" : "worktree",
      instanceId: thread.providerInstanceId,
    };
  }
  if (held.groupProjectIds && draftProjectId === null) return { ...empty, kind: "group" };
  if (draftProjectId !== null && !context.isScratch) {
    const project = (held.groupProjectIds ? choices : held.projects).find(
      (entry) =>
        entry.environmentId === environmentId &&
        entry.projectId === draftProjectId &&
        !isScratchProject(entry, held.scratchWorkspaceRoot),
    );
    if (!project) return { ...empty, kind: "unresolved" };
    return {
      ...empty,
      kind: "project",
      project,
      inventoryTarget: { kind: "project", projectId: draftProjectId },
      cwd: project.workspaceRoot,
      checkout: "registered",
    };
  }
  return {
    ...empty,
    kind: context.isScratch ? "scratch" : "environment",
    inventoryTarget: { kind: "environment" },
  };
}

export interface CheckoutPrompts {
  readonly state: "idle" | "loading" | "ready" | "error" | "unsupported";
  readonly status?: LibraryCheckoutLockStatus;
  readonly checkoutState?: LibraryCheckoutPin["checkoutState"];
  readonly unavailablePromptNames?: readonly string[] | undefined;
  readonly activePrompts?: readonly string[] | undefined;
  readonly instructions: readonly string[];
  readonly skills: readonly string[];
}

export function resolveSkillsPins(
  settings: ServerSettings | undefined,
  projectId: ProjectId | null,
  driver: ProviderDriverKind | undefined,
  thread?: readonly string[],
  checkout?: CheckoutPrompts | undefined,
) {
  const project = projectId === null ? undefined : settings?.projectSettingsOverrides[projectId];
  const defaults = settings?.defaultActivePromptSkills;
  const resolved = resolveEffectiveActivePromptSkills({
    projectFile: checkout?.activePrompts,
    enabled: settings?.activePromptsEnabled === true,
    thread,
    driver: driver === undefined ? undefined : project?.activePromptSkillsByDriver?.[driver],
    project: project?.defaultActivePromptSkills,
    environment: defaults?.length ? defaults : undefined,
  });
  const enabled = thread?.length !== 0 && settings?.activePromptsEnabled;
  const status = checkout?.status;
  const worktreeMissing = checkout?.checkoutState === "worktree-missing";
  const failed =
    !worktreeMissing && status !== undefined && status !== "absent" && status !== "valid";
  const unavailable = enabled && (failed || checkout?.state === "error");
  const reserved = new Set(
    (checkout?.unavailablePromptNames ?? checkout?.activePrompts ?? []).map(activePromptSkillKey),
  );
  const delivered = unavailable
    ? resolved.effective.filter((name) => !reserved.has(activePromptSkillKey(name)))
    : resolved.effective;
  const automatic = enabled && !unavailable ? (checkout?.instructions ?? []) : [];
  const pinned = new Set(resolved.effective.map(activePromptSkillKey));
  const fromCheckout =
    resolved.source === "project" && project?.defaultActivePromptSkills === undefined;
  return {
    ...resolved,
    effective: delivered,
    ...(status ? { checkoutStatus: status } : {}),
    ...(unavailable ? { unavailable: true } : {}),
    ...(fromCheckout ? { fromCheckout: true } : {}),
    ...(automatic.length
      ? {
          automatic,
          effective: [
            ...delivered,
            ...automatic.filter((name) => !pinned.has(activePromptSkillKey(name))),
          ],
        }
      : {}),
  };
}

export function summarizeSkillsDefaults(settings: ServerSettings, projects?: readonly ProjectId[]) {
  const defaults = settings.defaultActivePromptSkills;
  const list = (project: ProjectId) =>
    settings.projectSettingsOverrides[project]?.defaultActivePromptSkills ?? defaults;
  const first = projects?.[0] === undefined ? defaults : list(projects[0]);
  const paused = !settings.activePromptsEnabled;
  if (
    projects?.some((project) => {
      const next = list(project);
      return next.length !== first.length || next.some((name, index) => name !== first[index]);
    })
  ) {
    return { kind: "mixed", paused } as const;
  }
  return first.length === 0
    ? ({ kind: "off", paused } as const)
    : ({ kind: "count", count: first.length, paused } as const);
}

const legalPins = Schema.is(ActivePromptSkillNames);
export function validateSkillsPinEdit(
  before: readonly string[],
  next: readonly string[] | null,
  paused: boolean,
): "invalid-pins" | "reduce-pins" | "paused-add" | null {
  if (next === null) return null;
  if (!legalPins(next)) return "invalid-pins";
  if (!paused && legalPins(before)) return null;
  let matched = 0;
  for (const name of before) {
    if (next[matched] === name) matched += 1;
  }
  return matched === next.length ? null : paused ? "paused-add" : "reduce-pins";
}
