/* oxlint-disable t3code/no-untranslated-copy -- Example names stand in for user and registry data. */
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import {
  resolveSkillsLaunch,
  type SkillsHeldState,
  type SkillsLaunchContext,
} from "../skillsManager.ts";
import type { ConnectSkillsScopeRef } from "./connectRegistry.ts";
import type { SkillsManagerSnapshot, SkillsRemoteChip, SkillsRowView } from "./skillsManager.ts";

const environmentId = EnvironmentId.make("skills-fixture-host");
const projectId = ProjectId.make("skills-fixture-project");
const threadId = ThreadId.make("skills-fixture-thread");
const scratchId = ProjectId.make("skills-fixture-chat");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const stored = ["review"];
const project = {
  environmentId,
  projectId,
  workspaceRoot: "/example/registered",
  title: "Example Project",
};
const scratch = {
  environmentId,
  projectId: scratchId,
  workspaceRoot: "/example/chat",
  isScratch: true,
} as const;
const sibling = {
  ...project,
  projectId: ProjectId.make("skills-fixture-sibling"),
  title: "Another Checkout",
  workspaceRoot: "/example/sibling",
};
const thread = {
  environmentId,
  threadId,
  projectId,
  worktreePath: "/example/worktree",
  providerInstanceId: instanceId,
  activePromptSkills: stored,
};
const context: SkillsLaunchContext = {
  environmentId,
  savedThreadId: threadId,
  draftProjectId: null,
  isScratch: false,
};
const draft: SkillsLaunchContext = { ...context, savedThreadId: null, draftProjectId: projectId };
const held: SkillsHeldState = { projects: [project, scratch, sibling], thread };

const permissions = {
  listSkillInventory: true,
  readSkillInventoryFile: true,
  readActivePromptSkill: false,
  writeActivePromptSkill: true,
  deleteActivePromptSkill: true,
  createActivePromptSkill: true,
  setActivePrompts: true,
  updateSettings: true,
  getProjectHarnessPins: true,
  setProjectHarnessPins: true,
  readThreadInstructions: true,
  listLibrarySkillSummaries: true,
  list: true,
  readRevision: true,
  inspect: true,
  import: true,
  getSelection: true,
  previewSelection: true,
  commitSelection: true,
  previewExport: true,
  exportRevision: true,
  importRevision: true,
  previewTransfer: true,
  transfer: true,
  inspectSource: true,
  importSource: true,
  inspectCheckout: true,
  writeCheckoutLock: true,
  saveFile: false,
  deleteFile: false,
  writeLock: false,
  confirmPull: false,
  confirmPublish: false,
} satisfies SkillsManagerSnapshot["permissions"];

const nativeRow: SkillsRowView = {
  id: "inventory:worktree-review",
  ref: {
    kind: "inventory",
    environmentId,
    target: { kind: "thread", threadId },
    snapshotId: "a".repeat(32),
    copyId: "b".repeat(32),
  },
  name: "Review",
  description: "Review instructions held for this checkout",
  badges: ["workspace"],
  chips: [],
};
const packageId = "review-kit" as LibraryPackageId;
const revisionId = `sha256:${"d".repeat(64)}` as LibraryRevisionId;
const componentId = "review" as LibraryComponentId;
const privateRef: ConnectSkillsScopeRef = {
  origin: "https://relay.example.test",
  accountId: "skills-fixture-user",
  epoch: 1,
  generation: 1,
  scope: "private",
};
const teamRef: ConnectSkillsScopeRef = {
  ...privateRef,
  scope: "team:00000000-0000-4000-8000-000000000001",
};
const chip: SkillsRemoteChip = {
  ref: { source: privateRef, packageId, revisionId },
  displayName: "Personal",
  role: "owner",
  publisher: null,
  publishedAt: "2026-01-01T00:00:00.000Z",
  summaryStatus: "ok",
  skillsComplete: true,
  skillsNextCursor: null,
};
const teamChip: SkillsRemoteChip = {
  ...chip,
  ref: { ...chip.ref, source: teamRef },
  displayName: "Review Team",
  role: "member",
};
const remoteRow = (chips: readonly SkillsRemoteChip[]): SkillsRowView => ({
  id: "connect:review-kit:review",
  ref: { kind: "connect", actions: chips.map(({ ref }) => ref), componentId },
  name: "Remote Review",
  description: "Review instructions from the package",
  badges: [],
  chips,
});
const inventorySource = {
  id: "inventory",
  label: "inventory",
  status: "ready",
  hasMore: false,
  stale: false,
} as const;
const localSource = { ...inventorySource, id: "local", label: "local" } as const;
const personalSource = { ...inventorySource, id: "private", label: "Personal" } as const;
const teamSource = { ...inventorySource, id: teamRef.scope, label: teamChip.displayName } as const;
const personal = {
  ref: privateRef,
  displayName: chip.displayName,
  role: chip.role,
  status: "ready",
} as const;
const team = {
  ref: teamRef,
  displayName: teamChip.displayName,
  role: teamChip.role,
  status: "ready",
} as const;

const savedWorktree = {
  context,
  tab: "thread",
  launch: resolveSkillsLaunch(context, held),
  visible: true,
  packageTools: false,
  paused: false,
  locked: false,
  query: "",
  window: 0,
  localPackageFilter: null,
  teamScopes: [teamRef.scope],
  teams: [personal, team],
  teamsStatus: "ready",
  sources: [inventorySource, localSource, personalSource, teamSource],
  sourceProgress: {
    inventory: {
      mode: "skills",
      reason: "held",
      inventory: {
        coverage: "held",
        checkout: "worktree",
        instances: [],
        instancesTruncated: false,
      },
    },
  },
  rows: [nativeRow],
  busy: false,
  detail: null,
  permissions,
  pins: { source: "thread", configured: stored, effective: stored },
} satisfies SkillsManagerSnapshot;
const connect = {
  ...savedWorktree,
  tab: "connect",
  rows: [remoteRow([chip, teamChip])],
} satisfies SkillsManagerSnapshot;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const skillsManagerFixture = deepFreeze({
  savedWorktree,
  draft: {
    ...savedWorktree,
    context: draft,
    tab: "project",
    launch: resolveSkillsLaunch(draft, { ...held, draftInstanceId: instanceId }),
    rows: [],
    permissions: { ...permissions, setActivePrompts: false, readThreadInstructions: false },
    pins: { source: "project", configured: stored, effective: stored },
  },
  scratch: {
    ...savedWorktree,
    context: { ...context, isScratch: true },
    launch: resolveSkillsLaunch(context, {
      ...held,
      thread: { ...thread, projectId: scratchId, worktreePath: null },
    }),
    rows: [],
    permissions: { ...permissions, setProjectHarnessPins: false, getProjectHarnessPins: false },
    sourceProgress: {
      inventory: {
        mode: "skills",
        reason: "held",
        inventory: {
          coverage: "held",
          checkout: "environment",
          instances: [],
          instancesTruncated: false,
        },
      },
    },
  },
  groupPicker: {
    ...savedWorktree,
    context: { ...draft, draftProjectId: null },
    tab: "project",
    launch: resolveSkillsLaunch(
      { ...draft, draftProjectId: null },
      { ...held, groupProjectIds: [projectId, sibling.projectId] },
    ),
    rows: [],
    sources: [personalSource, teamSource],
    sourceProgress: {},
    permissions: Object.fromEntries(
      Object.keys(permissions).map((key) => [key, false]),
    ) as SkillsManagerSnapshot["permissions"],
    pins: { source: "none", configured: [], effective: [] },
  },
  heldOfflineQuery: {
    ...savedWorktree,
    query: "review",
    rows: [nativeRow, remoteRow([chip])],
    teamsStatus: "error",
    sources: [
      { ...inventorySource, status: "partial" },
      { ...localSource, status: "partial", hasMore: true },
      { ...personalSource, status: "error", stale: true },
      { ...teamSource, status: "error" },
    ],
    sourceProgress: {
      inventory: { mode: "held", reason: "held" },
      local: { mode: "skills", reason: "indexing" },
      private: { mode: "skills", reason: "offline" },
    },
  },
  truncatedHead: {
    ...connect,
    sources: [
      inventorySource,
      localSource,
      { ...personalSource, status: "truncated", hasMore: true },
    ],
    rows: [remoteRow([{ ...chip, skillsComplete: false, skillsNextCursor: "opaque-head-cursor" }])],
  },
  nextResultWindow: {
    ...connect,
    window: 1,
    query: "remote review",
    sources: [{ ...personalSource, hasMore: true }],
  },
  policyClear: {
    ...savedWorktree,
    tab: "project",
    paused: true,
    locked: true,
    pins: { source: "project", configured: stored, effective: [] },
    detail: {
      kind: "pins",
      scope: "driver",
      driver,
      stored,
      lockedByPolicy: { path: "activePromptsEnabled", organization: "Example Organization" },
    },
  },
  coalesced: connect,
  scopedEviction: {
    ...connect,
    rows: [remoteRow([chip])],
    detail: null,
    sources: [inventorySource, localSource, personalSource, { ...teamSource, status: "denied" }],
    teams: [personal, { ...team, ref: { ...teamRef, generation: 2 }, status: "denied" }],
    sourceProgress: { [teamRef.scope]: { mode: "skills" as const, reason: "denied" } },
  },
  globalEviction: {
    ...connect,
    rows: [],
    detail: null,
    teamScopes: [],
    teams: [],
    teamsStatus: "idle",
    sources: [inventorySource, localSource, { ...personalSource, status: "unavailable" }],
  },
} satisfies Record<string, SkillsManagerSnapshot>);
