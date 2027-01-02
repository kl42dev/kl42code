// @effect-diagnostics nodeBuiltinImport:off -- Real Git, native FFI, and SQLite fixtures for Skills maintenance gate tests.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SCAN_CACHE_FILE_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Sqlite from "./persistence/Sqlite.ts";
import { runMigrations } from "./persistence/Migrations.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  TaskFolderError,
  type OrchestrationV2AppThread,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "./config.ts";
import * as PackageLibrary from "./library/PackageLibrary.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { T3_WORKTREE_MARKER } from "./worktreeOwnership.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { TaskFolderStore } from "./workspace/TaskFolderStore.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as Excludes from "./skills/GitSkillExcludes.ts";
import * as SkillTarget from "./skills/SkillMutationTarget.ts";
import * as SkillWorker from "./skills/SkillMutationWorker.ts";
import * as SkillExecutor from "./skills/SkillOperationExecutor.ts";
import * as SkillJournal from "./skills/SkillOperationJournal.ts";
import { observeBoundarySlots } from "./skills/SkillOperationObservation.ts";
import * as SkillReviews from "./skills/SkillOperationReviews.ts";
import * as SkillStartup from "./skills/SkillOperationStartup.ts";
import { SkillPlacementStore } from "./skills/SkillPlacementStore.ts";
import { SkillPlacements } from "./skills/SkillPlacements.ts";
import { isSupportedWorkerHost } from "./skills/skillMutationWorkerMain.ts";
import { buildMaintenanceRootKeys } from "./skills/skillOperationClaims.ts";
import { makeCombinedCopyStartupObserver } from "./skills/skillOperationRepair.ts";
import * as SkillSetup from "./skills/skillSetup.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(
        storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-1"),
              kind: "command",
              createdAt: at(0),
            },
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      resetIn,
      idle,
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((stat) =>
      Option.getOrElse(
        Option.map(stat.blocks, (blocks) => Number(blocks) * 512),
        () => Number(stat.size),
      ),
    ),
  );

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  sqlOverride?: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = (cwd: string, args: string[]) =>
      git.execute({ operation: "cleanup-test", cwd, args });
    yield* command(repo, ["init", "-b", "main"]);
    yield* command(repo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(repo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${repo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${repo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(repo, ["add", "."]);
    yield* command(repo, ["commit", "-m", "initial"]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = `${config.worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    let settings: import("@t3tools/contracts").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let outboxStatus: string | null = null;
    let scheduledThreadIds: string[] = [];
    let wakeThreadIds: string[] = [];
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let gitInspections = 0;
    let snapshotReads = 0;
    let terminalListener: ((event: TerminalMetadataStreamEvent) => Effect.Effect<void>) | undefined;
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const activated = yield* Deferred.make<void>();
    const context = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            if (input.args[0] === "status") statusCommands++;
            // Before Git's own clean check: inside `git worktree remove`, or on
            // Windows the same status check the removal makes before deleting.
            if (
              editBeforeRemoval &&
              (input.args.includes("remove") || input.args.includes("--porcelain"))
            )
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            return yield* git.execute(input);
          }),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const visible = threads.filter((thread) => thread.deletedAt === null);
            return {
              threads:
                input?.location === "archive"
                  ? []
                  : visible.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                input?.location === "active"
                  ? []
                  : visible.filter((thread) => thread.archivedAt !== null),
            };
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.branch != null) {
              const branch = command.branch;
              threads = threads.map((thread) =>
                thread.id === command.threadId && thread.branch === command.expectedBranch
                  ? { ...thread, branch }
                  : thread,
              );
            }
            return { sequence: 0, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => result.stdout.trim() || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            return sessionLive;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.suspend(() => events),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(
        SqlClient.SqlClient,
        sqlOverride ??
          (((strings: TemplateStringsArray) =>
            Effect.sync(() =>
              strings.join("").includes("retained_checkpoint_threads")
                ? []
                : openSessionCwd !== null &&
                    strings.join("").includes("projection_provider_sessions")
                  ? [
                      {
                        payload_json: JSON.stringify({
                          id: "session-1",
                          driver: "codex",
                          providerInstanceId: "codex",
                          status: "ready",
                          cwd: openSessionCwd,
                          model: null,
                          capabilities: CodexProviderCapabilitiesV2,
                          createdAt: "2026-06-01T12:00:00.000Z",
                          updatedAt: "2026-06-01T12:00:00.000Z",
                          lastError: null,
                        }),
                      },
                    ]
                  : outboxStatus !== null &&
                      strings.join("").includes("orchestration_v2_effect_outbox")
                    ? [{ status: outboxStatus }]
                    : strings.join("").includes("deleted_at IS NOT NULL")
                      ? deletedThreads.map((thread) => ({
                          payload_json: JSON.stringify(thread),
                          workspaceRoot: repo,
                        }))
                      : strings.join("").includes('AS "worktreePath"')
                        ? [
                            ...threads.flatMap((thread) => thread.worktreePath ?? []),
                            ...storedWorktreePaths,
                          ].map((worktreePath) => ({ worktreePath }))
                        : strings.join("").includes("scheduled_tasks")
                          ? scheduledThreadIds.map((threadId) => ({ threadId }))
                          : strings.join("").includes("thread_pings")
                            ? wakeThreadIds.map((threadId) => ({ threadId }))
                            : [],
            )) as unknown as SqlClient.SqlClient),
      ),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        subscribeMetadata: (
          listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
        ) =>
          Effect.sync(() => {
            terminalListener = listener;
            return () => {};
          }),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
      Effect.provideService(SkillExecutor.SkillOperationExecutor, {
        withMaintenancePermit: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.map(effect, (value) => ({ kind: "acquired" as const, value })),
      } as unknown as SkillExecutor.SkillOperationExecutor["Service"]),
      Effect.provideService(SkillJournal.SkillOperationJournal, {
        findActiveClaimForRoots: () => Effect.succeed(null),
      } as unknown as SkillJournal.SkillOperationJournal["Service"]),
      Effect.provideService(SkillWorker.SkillMutationWorker, {
        dispatch: (job: { readonly op: string }) =>
          job.op === "listLeftovers"
            ? Effect.succeed([])
            : Effect.die(new Error(`Unexpected worker op in cleanupFixture: ${job.op}`)),
      } as unknown as SkillWorker.SkillMutationWorker["Service"]),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      setTerminals: (terminals: TerminalSummary[]) =>
        terminalListener?.({ type: "snapshot", terminals }) ?? Effect.void,
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      fs,
      worktree,
      config,
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setOutboxStatus: (status: string | null) => {
        outboxStatus = status;
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setWakeThreadIds: (next: string[]) => {
        wakeThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        terminalListener?.({
          type: "upsert",
          terminal: {
            threadId: "thread-1",
            terminalId: "terminal-1",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
            ...paths,
          },
        }) ?? Effect.void,
      gitInspections: () => gitInspections,
      fullStatusCalls: () => fullStatusCalls,
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      sessionLiveChecks: () => sessionLiveChecks,
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });
const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* fixture.fs.symlink(adminDir.trim(), `${worktree}/.git`);
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
    })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const retained = [
          ...(yield* addThread("active")),
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("waits for a deleted thread's pending checkpoint effects", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("capturing", { deleted: true });
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "capture",
          command_id: "capture",
          thread_id: "capturing",
          effect_type: "checkpoint.capture",
          payload_json: "{}",
          status: "running",
          available_at: "2026-01-01T00:00:00Z",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        })}`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(refs.toSorted());
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("deletes a symbolic checkpoint ref without its target or neighbouring refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, command, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("deleted", { deleted: true });
        yield* command(repo, ["symbolic-ref", refs[0]!, "refs/heads/main"]);
        const retained = [
          "refs/t3/unrelated/0",
          `${refs[1]}-other`,
          refs[1]!.replace(/1$/, "2/nested"),
        ];
        for (const ref of retained) yield* command(repo, ["update-ref", ref, "HEAD"]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        yield* command(repo, ["show-ref", "--verify", "refs/heads/main"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("cleans more checkpoint refs than default git output holds", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, addThread, listRefs } = yield* checkpointCleanupFixture();
        const git = yield* GitVcsDriver.GitVcsDriver;
        const prefix = (yield* addThread("many-checkpoints", { deleted: true }))[0]!.slice(0, -1);
        yield* git.execute({
          operation: "cleanup-test.seed-checkpoints",
          cwd: repo,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 12_283 },
            (_, ordinal) => `update ${prefix}${ordinal} HEAD\n`,
          ).join(""),
        });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("removes a worktree whose ignored folder holds a gitfile pointing nowhere", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
      yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: ../.git/modules/x\n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry?.reason).not.toBe("Contains a nested Git repository");
      expect(entry).toMatchObject({ outcome: "removed" });
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

it.live("keeps a worktree whose gitfile target exists only with its trailing space", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      yield* fs.makeDirectory(`${worktree}/dist/suite/git `, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: git \n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry).toMatchObject({ outcome: "kept", reason: "Contains a nested Git repository" });
    }),
  ),
);

const submoduleCleanupFixture = () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

it.live("inspects a pnpm store excluded from reclaimed bytes for nested repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
      const nested = `${worktree}/node_modules/.pnpm/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      yield* fs.writeFileString(
        `${worktree}/node_modules/.modules.yaml`,
        JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
      );
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live("keeps an ignored repository inside a registered submodule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, submodule, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const nested = `${submodule}/dist/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads } = yield* cleanupFixture();
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = `${repo}/dist/${name}`;
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
        yield* command(folder, ["add", "."]);
        yield* command(folder, ["commit", "-m", "initial"]);
        return { name, path: folder };
      });
      const api = yield* trackedRepository("api");
      const web = yield* trackedRepository("web");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          workspaceRoot: repo,
          trackedFolders: [api, web],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
      });
      const root = taskFolder.root;
      setTaskFolders(taskFolders);
      setThreads([
        shell({ branch: "task", worktreePath: root }),
        shell({
          id: ThreadId.make("thread-recent-checkout"),
          branch: "task",
          worktreePath: `${root}/dist/api`,
          lineage: {
            rootThreadId: ThreadId.make("thread-recent-checkout"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          createdAt: at(-DAY_MS),
          updatedAt: at(-DAY_MS),
        }),
      ]);
      const shared = yield* service.runNow;
      expect(shared.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "kept",
        reason: "Shared by 2 threads",
      });
      expect(yield* fs.exists(`${root}/dist/api/tracked.txt`)).toBe(true);

      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);

      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        {
          path: `${root}/dist/api`,
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        },
        { path: `${root}/dist/web`, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(
        report.entries.find((entry) => entry.path === `${root}/dist/web`)?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
      expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      yield* command(`${root}/dist/api`, ["checkout", "--", "tracked.txt"]);
      const second = yield* service.runNow;

      expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
        [`${root}/dist/api`, root].map((path) =>
          expect.objectContaining({ path, outcome: "removed" }),
        ),
      );
      expect(yield* fs.exists(root)).toBe(false);
      expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
    }),
  ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
      yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps nested submodule files protected by the current keep rule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      setPolicy("uncommitted-changes");
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

it.live("keeps submodules when stored repository metadata is malformed", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("inspected") });
      expect(yield* fs.exists(worktree)).toBe(true);
      expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
        "keep while the worktree stays\n",
      );
    }),
  ),
);

it.live("preserves late tracked edits when submodules were never initialized", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      const { service, fs, worktree, command } = fixture;
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(
        `${worktree}/.gitmodules`,
        '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
      );
      yield* command(worktree, ["add", ".gitmodules"]);
      yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
      yield* fs.makeDirectory(`${worktree}/module`);
      fixture.editBeforeRemoval();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "failed" });
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
    }),
  ),
);

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store through a symlinked parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      });
      const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
      yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({ ...settled, id: ThreadId.make("other"), worktreePath: `${linkedParent}/feature` }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store in different case on Windows", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({
          ...settled,
          id: ThreadId.make("other"),
          worktreePath: fixture.worktree.toUpperCase(),
        }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent"] as const)(
    "removes a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          threadId: owner.id,
          outcome: "removed",
          reason: "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("leaves a deleted owner's subagent on the owner's saved branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner)]);
      yield* fixture.command(fixture.worktree, ["switch", "-c", "renamed"]);
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Repository or branch changed",
      });
      // The deleted owner cannot follow, so moving its subagent would split their records.
      expect(fixture.threadBranches()).toEqual(["feature"]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("applies the remaining subagent's rules when deletion cleanup is off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
        worktreeOnDelete: false,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: "removed",
        reason: "Inactive for 30 days",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        child.id,
        Effect.gen(function* () {
          expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
            threadId: owner.id,
            outcome: "kept",
            reason: "Provider session is still open",
          });
          fixture.setSessionLive(false);
        }),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree once its terminal closes and its session stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.setTerminals([
          {
            threadId: owner.id,
            terminalId: "terminal-1",
            cwd: fixture.worktree,
            worktreePath: fixture.worktree,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: DateTime.formatIso(at(0)),
          },
        ]);
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Open terminal",
            });
            yield* fixture.setTerminals([]);
          }),
          fixture.repo,
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "retries a deleted thread's worktree kept for another reason when a session in it stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Has uncommitted changes (1 file)",
            });
            yield* fixture.fs
              .writeFileString(`${fixture.worktree}/tracked.txt`, "original\n")
              .pipe(Effect.orDie);
          }),
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("does not sweep for a kept deleted worktree when a session elsewhere stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        ThreadId.make("thread-elsewhere"),
        Effect.void,
        fixture.repo,
      );
      expect(reads).toBe(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "does not sweep for a deleted thread whose cleanup effect failed when a session elsewhere stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        fixture.setOutboxStatus("failed");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          ThreadId.make("thread-elsewhere"),
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Thread deletion is still pending",
            });
          }),
          fixture.repo,
        );
        expect(reads).toBe(0);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree when its session stops during the deletion's sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        const startupSwept = yield* Deferred.make<void>();
        const sessionChecked = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const deleted = {
          id: EventId.make("event:thread-deleted"),
          type: "thread.deleted",
          threadId: owner.id,
          occurredAt: at(0),
          payload: owner,
        } as unknown as OrchestrationV2DomainEvent;
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:session-stopped"),
          type: "provider-session.updated",
          threadId: owner.id,
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(startupSwept)).pipe(
            Stream.flatMap(() => Stream.make(deleted)),
            Stream.concat(Stream.fromEffect(Deferred.await(sessionChecked)).pipe(Stream.drain)),
            Stream.concat(Stream.make(stopped)),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        fixture.setDeletedThreads([owner]);
        fixture.setOpenSessionCwd(fixture.worktree);
        // The deletion's sweep sees the session live; it stops before that sweep publishes its result.
        fixture.setOnLiveCheck(
          Effect.gen(function* () {
            fixture.setOnLiveCheck(Effect.void);
            yield* Deferred.succeed(sessionChecked, undefined);
            yield* Deferred.await(delivered);
            fixture.setSessionLive(false);
          }),
        );
        yield* Deferred.succeed(startupSwept, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("orphan worktree reports", () => {
  it.live("acts only on worktrees T3 created inside a project's worktree directory", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnDelete: true,
        });
        // Being inside the configured folder never counts; T3's marker does.
        yield* fixture.fs.writeFileString(
          `${fixture.repo}/t3.json`,
          '{"worktreesDirectory":".wt"}',
        );
        yield* fixture.fs.makeDirectory(`${fixture.repo}/.wt/hub`, { recursive: true });
        const created = `${fixture.repo}/.wt/feature`;
        yield* fixture.command(fixture.repo, ["worktree", "move", fixture.worktree, created]);
        const markerPath = yield* fixture.command(created, [
          "rev-parse",
          "--git-path",
          T3_WORKTREE_MARKER,
        ]);
        yield* fixture.fs.writeFileString(markerPath.stdout.trim(), "created\n");
        const mine = `${fixture.repo}/.wt/hub/mine`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "mine", mine]);
        yield* fixture.fs.writeFileString(`${mine}/.env`, "SECRET=1\n");
        const unused = `${fixture.repo}/.wt/hub/unused`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "unused", unused]);
        yield* fixture.fs.utimes(unused, 1, 1);
        fixture.setStoredWorktreePaths([created, mine]);
        fixture.setDeletedThreads([
          shell({ branch: "feature", worktreePath: created }),
          shell({ id: ThreadId.make("user-worktree-thread"), branch: "mine", worktreePath: mine }),
        ]);
        fixture.setThreads([]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === created)?.outcome).toBe("removed");
        expect(yield* fixture.fs.exists(created)).toBe(false);
        expect(report.entries.find((entry) => entry.path === mine)).toMatchObject({
          outcome: "kept",
          reason: "T3 Code did not create this worktree",
        });
        expect(yield* fixture.fs.exists(`${mine}/.env`)).toBe(true);
        expect(report.entries.some((entry) => entry.path === unused)).toBe(false);
      }),
    ),
  );

  it.live("keeps a T3-created worktree that another worktree sits inside", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnDelete: true,
          worktreeKeepWhen: "tracked-changes",
        });
        const nested = `${fixture.worktree}/.wt/user-owned`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "user-owned", nested]);
        yield* fixture.fs.writeFileString(`${nested}/.env`, "SECRET=1\n");
        fixture.setDeletedThreads([shell({ branch: "feature", worktreePath: fixture.worktree })]);
        fixture.setThreads([]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === fixture.worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fixture.fs.exists(`${nested}/.env`)).toBe(true);
      }),
    ),
  );

  it.live("reports unused worktrees T3 created in a project's worktree directory", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const created = `${fixture.repo}/.wt/feature`;
        yield* fixture.fs.makeDirectory(`${fixture.repo}/.wt`);
        yield* fixture.command(fixture.repo, ["worktree", "move", fixture.worktree, created]);
        const markerPath = yield* fixture.command(created, [
          "rev-parse",
          "--git-path",
          T3_WORKTREE_MARKER,
        ]);
        yield* fixture.fs.writeFileString(markerPath.stdout.trim(), "created\n");
        yield* fixture.fs.utimes(created, 1, 1);
        fixture.setStoredWorktreePaths([]);
        fixture.setThreads([]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === created)?.reason).toBe(
          "No thread uses this worktree",
        );
      }),
    ),
  );

  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: `${fixture.config.worktreesDir}/busy-${index}`,
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(`${fixture.config.worktreesDir}/busy-${index}`);
        }
        const orphans = ["one", "two"].map(
          (name) => `${fixture.config.worktreesDir}/repository/${name}`,
        );
        for (const orphan of orphans) {
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(
          report.entries
            .slice(0, 2)
            .map((entry) => entry.path)
            .sort(),
        ).toEqual(orphans);
        expect(report.counts).toEqual({ removed: 0, kept: 207, failed: 0 });
        expect(report.omittedCount).toBe(7);
      }),
    ),
  );

  it.live.each(["canonical", "win32", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform === "win32" ? "win32" : "linux"),
          );
          fixture.setThreads([]);
          const ancestor = `${fixture.config.worktreesDir}/repository/stack`;
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* fixture.fs.symlink(worktree, alias);
          fixture.setStoredWorktreePaths([
            platform === "canonical"
              ? alias
              : platform === "win32"
                ? worktree.toUpperCase()
                : worktree,
          ]);
          yield* fixture.fs.utimes(ancestor, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.live("continues reporting when a project root cannot be probed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const loop = `${fixture.repo}/loop`;
        yield* fixture.fs.symlink(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live.each(["active", "outside-active-snapshot"] as const)(
    "does not report a folder referenced by a thread (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const worktreePath = `${fixture.config.worktreesDir}/repository/referenced`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "referenced",
            worktreePath,
          ]);
          fixture.setThreads(
            location === "active"
              ? [shell({ branch: "referenced", worktreePath, status: "running" })]
              : [],
          );
          if (location !== "active")
            fixture.setStoredWorktreePaths([fixture.worktree, worktreePath]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries.filter((entry) => entry.threadId === null)).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "nested", "symlink"] as const)(
    "does not report a folder containing a project checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const worktreePath = `${fixture.config.worktreesDir}/repository/project-checkout`;
          yield* fixture.fs.makeDirectory(`${worktreePath}/nested`, { recursive: true });
          const alias = `${fixture.repo}/alias`;
          if (location === "symlink") yield* fixture.fs.symlink(`${worktreePath}/nested`, alias);
          fixture.setProjectRoots([
            fixture.repo,
            location === "exact"
              ? worktreePath
              : location === "nested"
                ? `${worktreePath}/nested`
                : alias,
          ]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "contains", "symlink"] as const)(
    "does not report project internals under a custom managed root (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const source = `${fixture.repo}/src`;
          yield* fixture.fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          const alias = `${fixture.config.worktreesDir}/project-alias`;
          if (location === "symlink") {
            yield* fixture.fs.symlink(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          if (location === "contains") fixture.setProjectRoots([fixture.repo, `${source}/nested`]);
          fixture.setSettings({
            worktreesDirectory: location === "contains" ? source : fixture.repo,
          });
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(`${source}/nested/deep`)).toBe(true);
        }),
      ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, owner: "folder", customFolderOutcome: "removed" },
    {
      home: "a git worktree's dev",
      worktreeHome: true,
      owner: "folder",
      customFolderOutcome: "kept",
    },
    {
      home: "a git worktree's dev",
      worktreeHome: true,
      owner: "marker",
      customFolderOutcome: "kept",
    },
    {
      home: "a git worktree's dev",
      worktreeHome: true,
      owner: "previous folder",
      customFolderOutcome: "kept",
    },
  ] as const)(
    "on $home home, a worktree owned by its $owner ends $customFolderOutcome",
    ({ worktreeHome, owner, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree =
            owner === "previous folder" ? `${customFolder}/repo/seeded` : `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          if (owner === "folder") fixture.setSettings({ worktreesDirectory: customFolder });
          if (owner === "previous folder")
            fixture.setSettings({ previousWorktreesDirectories: [customFolder] });
          if (owner === "marker") {
            const markerPath = yield* fixture.command(realWorktree, [
              "rev-parse",
              "--git-path",
              T3_WORKTREE_MARKER,
            ]);
            yield* fs.writeFileString(markerPath.stdout.trim(), "created\n");
          }
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live("skips symbolic links at both directory levels and disabled cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const outside = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.makeDirectory(`${outside}/checkout`);
        const projectDirectory = `${fixture.config.worktreesDir}/repository`;
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* fixture.fs.symlink(outside, `${fixture.config.worktreesDir}/linked-project`);
        yield* fixture.fs.symlink(`${outside}/checkout`, `${projectDirectory}/linked-checkout`);
        yield* fixture.fs.symlink(`${outside}/missing`, `${projectDirectory}/dangling-link`);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = `${projectDirectory}/orphan`;
        yield* fixture.fs.makeDirectory(orphan);
        fixture.disable();
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("reports ordinary folders with an honest reason and keeps their files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = `${fixture.config.worktreesDir}/repository/leftover`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/payload`, "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, `${folder}/payload`),
            reason: "No thread uses this folder, and it isn't a git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(`${folder}/payload`)).toBe("leftover data");
      }),
    ),
  );

  it.live("reports linked worktrees nested deeper inside a plain folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const deep = `${fixture.config.worktreesDir}/repository/deep`;
        const worktrees = [`${deep}/a/b`, `${replay}/1376`];
        for (const [index, worktree] of worktrees.entries()) {
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            `nested-${index}`,
            worktree,
          ]);
        }
        for (const folder of [...worktrees, `${deep}/a`, deep, replay]) {
          yield* fixture.fs.utimes(folder, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(
          report.entries
            .map((entry) => ({ path: entry.path, reason: entry.reason }))
            .sort((left, right) => String(left.path).localeCompare(String(right.path))),
        ).toEqual(worktrees.map((path) => ({ path, reason: "No thread uses this worktree" })));
      }),
    ),
  );

  it.live("still reports a plain folder whose nested worktree registration is stale", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const worktree = `${replay}/1376`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "locked", worktree]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
        yield* fixture.fs.rename(worktree, `${replay}/moved`);
        yield* fixture.fs.makeDirectory(worktree);
        yield* fixture.fs.utimes(replay, 1, 1);
        expect((yield* fixture.service.runNow).entries.map((entry) => entry.path)).toEqual([
          replay,
        ]);
      }),
    ),
  );

  it.live("does not report nested worktrees inside a project checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const project = `${fixture.config.worktreesDir}/repository/replay/project`;
        const worktree = `${project}/nested`;
        yield* fixture.fs.makeDirectory(project, { recursive: true });
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
        for (const folder of [worktree, project]) yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.effect(
    "measures new orphans first and rotates cached refreshes when the budget runs out, not counting discovery",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const clock = yield* Clock.Clock;
          let now = NOW_MS;
          let parent: string | undefined;
          let slowDirectory: string | undefined;
          let slowDiscovery: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              currentTimeMillis: Effect.sync(() => now),
            }),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                fs.readDirectory(directory, options).pipe(
                  Effect.map((names) => {
                    if (directory === slowDirectory || directory === slowDiscovery) now += 30_000;
                    return directory === parent ? names.sort() : names;
                  }),
                ),
            }),
          );
          fixture.setThreads([]);
          parent = `${fixture.config.worktreesDir}/repository`;
          const cached = `${parent}/a-cached`;
          const later = `${parent}/b-cached`;
          const discovered = `${parent}/c-discovered`;
          for (const directory of [cached, later]) {
            yield* fs.makeDirectory(`${directory}/build`, { recursive: true });
            yield* fs.utimes(directory, 1, 1);
          }
          const bundle = `${later}/build/bundle.js`;
          yield* fs.writeFileString(bundle, "x".repeat(64 * 1024));
          const size = yield* allocatedBytes(fs, bundle);
          const first = yield* fixture.service.runNow;
          expect(first.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDirectory = `${cached}/build`;
          yield* fs.remove(bundle);
          yield* fs.makeDirectory(discovered);
          yield* fs.utimes(discovered, 1, 1);
          const second = yield* fixture.service.runNow;
          expect(second.entries.find((entry) => entry.path === discovered)?.bytes).toBe(0);
          expect(second.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDiscovery = parent;
          const third = yield* fixture.service.runNow;
          expect(third.entries.find((entry) => entry.path === later)?.bytes).toBe(0);
        }),
      ),
  );

  it.live("retains the last orphan size on a failed refresh and can refresh it later", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadable: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(
                directory === unreadable ? `${directory}/missing-directory` : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        const build = `${orphan}/build`;
        const bundle = `${build}/bundle.js`;
        yield* fs.makeDirectory(build, { recursive: true });
        yield* fs.writeFileString(bundle, "build output");
        yield* fs.utimes(orphan, 1, 1);
        const size = yield* allocatedBytes(fs, bundle);
        const orphanBytes = Effect.map(
          fixture.service.runNow,
          (report) => report.entries.find((entry) => entry.path === orphan)?.bytes,
        );
        expect(yield* orphanBytes).toBe(size);
        yield* fs.remove(bundle);
        unreadable = build;
        expect(yield* orphanBytes).toBe(size);
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(0);
      }),
    ),
  );

  it.live("continues after an inaccessible directory's git probe", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if ((yield* HostProcess.isWindows) || (yield* HostProcess.UserId) === 0)
          return context.skip();
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const blocked = `${fixture.config.worktreesDir}/a-inaccessible`;
        const orphan = `${fixture.config.worktreesDir}/z-repository/orphan`;
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(`${orphan}/file`, "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, `${orphan}/file`),
          }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["win32", "linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          fixture.setThreads([]);
          const parent = `${fixture.config.worktreesDir}/repository`;
          const referenced = `${parent}/Referenced`;
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          fixture.setStoredWorktreePaths([fixture.worktree, referenced.toUpperCase()]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual(
            platform === "win32" ? [] : [referenced],
          );
        }),
      ),
  );

  it.live.each([
    ["win32", "cwd"],
    ["win32", "worktreePath"],
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live.each(["win32", "linux"] as const)(
    "matches a provider session at the worktree root with host casing rules (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          fixture.setOpenSessionCwd(fixture.worktree.toUpperCase());
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Provider session is still open" }
              : { outcome: "removed" },
          );
        }),
      ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
          const events = yield* Queue.unbounded<{
            readonly event: OrchestrationV2DomainEvent;
            readonly processed: Deferred.Deferred<void>;
          }>();
          yield* fixture.activate(
            Stream.fromQueue(events).pipe(
              Stream.flatMap(({ event, processed }) =>
                Stream.succeed(event).pipe(
                  Stream.concat(
                    // The next pull acknowledges that the listener handled this event.
                    Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
          );
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* fixture.service.drain;
          const startupReads = fixture.snapshotReads();
          const publish = Effect.fn("StorageCleanupTest.publish")(function* (
            event: OrchestrationV2DomainEvent,
          ) {
            const processed = yield* Deferred.make<void>();
            yield* Queue.offer(events, { event, processed });
            yield* Deferred.await(processed);
            yield* fixture.service.drain;
          });
          const sessionUpdated = (
            status: "ready" | "error" | "stopped",
            text: string,
          ): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:session:${status}:${text}`),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("pi"),
              providerInstanceId: ProviderInstanceId.make("pi"),
              status,
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilitiesV2,
              extensionStatuses: text === "" ? [] : [{ key: "watch", text }],
              createdAt: at(-DAY_MS),
              updatedAt: at(0),
              lastError: status === "error" ? "Rate limited" : null,
            },
          });
          yield* publish(sessionUpdated("ready", "Watching"));
          expect(fixture.snapshotReads()).toBe(startupReads);
          expect(fixture.sessionLiveChecks()).toBe(0);
          for (let index = 0; index < 5; index++) {
            yield* publish(sessionUpdated("error", `Watching ${index} files`));
            expect(fixture.snapshotReads()).toBe(startupReads);
          }
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 5 : 0);

          // Release removes the live entry before publishing its final error update.
          fixture.setSessionLive(false);
          yield* publish(sessionUpdated("error", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          yield* publish(sessionUpdated("stopped", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          fixture.setSessionLive(true);
          yield* publish({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: { ...shell({ deletedAt: at(0) }), lastVisitedAt: null },
          });
          // Deletion always sweeps so the deleted thread's checkpoint refs are pruned.
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete) + 1);
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
        }),
      ),
  );
  it.effect("automatically removes an eligible archived thread checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [
            {
              threadId: "thread-1",
              path: fixture.worktree,
              outcome: "removed",
              reason: "Inactive for 30 days",
            },
          ],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.live("removes a T3-created worktree an imported thread moved into", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const id = ThreadId.make("import:omp:01a1a0d2-d186-776b-baab-ccb67f455adb");
        fixture.setDeletedThreads([
          shell({
            id,
            lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            branch: "feature",
            worktreePath: fixture.worktree,
          }),
        ]);
        fixture.setThreads([]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === id)?.outcome).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
        fixture.setProjectRoots([scratchRoot]);
        fixture.setStoredWorktreePaths([]);
        // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: folder, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(folder)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a Git repository of its own",
      policy: "tracked-changes",
      repository: ".git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
    {
      name: "a ping or a watch that will wake it",
      policy: "tracked-changes",
      wakes: true,
      reason: "Thread has a ping it was not told of, or a watch",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      wakes,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly wakes?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          if (wakes) fixture.setWakeThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps an eligible checkout whose thread a ping or a watch will wake", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        fixture.setWakeThreadIds(["thread-1"]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toMatchObject([
          { outcome: "kept", reason: "Thread has a ping it was not told of, or a watch" },
        ]);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = `${fixture.config.worktreesDir}/legacy-root`;
        yield* fixture.fs.writeFileString(legacyRoot, "");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: `${legacyRoot}/stored-workspace` }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([]);
        expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live("reports allocated bytes of single-link files without following symlinks", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const outside = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${outside}/external`, "must not count");
        yield* fs.writeFileString(`${outside}/store-file`, "shared ".repeat(10_000));
        yield* fs.makeDirectory(`${worktree}/node_modules/nested`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/nested/file`, "count me");
        sizes.push(yield* allocatedBytes(fs, `${worktree}/node_modules/nested/file`));
        yield* fs.link(`${outside}/store-file`, `${worktree}/node_modules/hardlinked`);
        yield* fs.symlink(outside, `${worktree}/node_modules/directory-link`);
        yield* fs.symlink(`${outside}/external`, `${worktree}/node_modules/file-link`);
        yield* fs.symlink(`${outside}/missing`, `${worktree}/node_modules/dangling-link`);
        const report = yield* service.runNow;
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes, files: null });
        expect(report.bytesFreed).toBe(bytes);
        expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
        expect(yield* fs.readFileString(`${outside}/store-file`)).toBe("shared ".repeat(10_000));
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.live.each(["same-device", "other-device", "no-manifest"] as const)(
    "counts the pnpm virtual store only when its store forces copies (%s)",
    (store) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "pnpm-store-" });
          const statted: string[] = [];
          const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (target) => {
                statted.push(target);
                return fs.lstat(target);
              },
              stat: (target) =>
                fs
                  .stat(target)
                  .pipe(
                    Effect.map((info) =>
                      store === "other-device" && target === storeDir
                        ? { ...info, dev: info.dev + 1n }
                        : info,
                    ),
                  ),
            }),
          );
          setPolicy("tracked-changes");
          const nodeModules = `${worktree}/node_modules`;
          yield* fs.makeDirectory(`${nodeModules}/.pnpm/pkg@1.0.0`, { recursive: true });
          yield* fs.makeDirectory(`${nodeModules}/.vite`);
          yield* fs.writeFileString(
            `${nodeModules}/.pnpm/pkg@1.0.0/index.js`,
            "clone ".repeat(10_000),
          );
          yield* fs.writeFileString(`${nodeModules}/.vite/deps.js`, "cache");
          if (store !== "no-manifest")
            yield* fs.writeFileString(
              `${nodeModules}/.modules.yaml`,
              JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
            );
          const counted = [
            ...(yield* fs.readDirectory(worktree)).flatMap((name) =>
              name === "node_modules" ? [] : [`${worktree}/${name}`],
            ),
            `${nodeModules}/.vite/deps.js`,
            ...(store === "no-manifest" ? [] : [`${nodeModules}/.modules.yaml`]),
            ...(store === "same-device" ? [] : [`${nodeModules}/.pnpm/pkg@1.0.0/index.js`]),
          ];
          const bytes = (yield* Effect.forEach(counted, (file) => allocatedBytes(fs, file))).reduce(
            (sum, size) => sum + size,
            0,
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes });
          expect(statted.includes(`${nodeModules}/.pnpm/pkg@1.0.0/index.js`)).toBe(
            store !== "same-device",
          );
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        setPolicy("tracked-changes");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withWorkspaceLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("removes a worktree whose .git file git-annex replaced with a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, fs } = fixture;
        yield* annexWorktree(fixture, worktree);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes an eligible worktree whose ignored files take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const walking = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let slowPath: string | undefined;
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (target === slowPath) {
                  yield* Deferred.succeed(walking, undefined);
                  yield* Deferred.await(release);
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(`${fixture.worktree}/node_modules/pkg`, { recursive: true });
        yield* fs.writeFileString(`${fixture.worktree}/node_modules/pkg/index.js`, "export {};\n");
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(walking);
        yield* TestClock.adjust("31 seconds");
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect("removes a worktree owned by a repository other than the project root", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { fs, command, config } = fixture;
        const oldRepo = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-old-repo-" }),
        );
        yield* command(oldRepo, ["init", "-b", "main"]);
        yield* command(oldRepo, ["config", "user.email", "cleanup@example.test"]);
        yield* command(oldRepo, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${oldRepo}/tracked.txt`, "original\n");
        yield* command(oldRepo, ["add", "."]);
        yield* command(oldRepo, ["commit", "-m", "initial"]);
        yield* fs.makeDirectory(`${config.worktreesDir}/old-repo`, { recursive: true });
        const oldWorktree = `${config.worktreesDir}/old-repo/feature`;
        yield* command(oldRepo, ["worktree", "add", "-b", "feature", oldWorktree]);
        fixture.setThreads([shell({ branch: "feature", worktreePath: oldWorktree })]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === oldWorktree)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(oldWorktree)).toBe(false);
        expect((yield* command(oldRepo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          oldWorktree,
        );
      }),
    ),
  );
  it.effect.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
    [
      "an archived thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({
          id: ThreadId.make("thread-2"),
          branch: "feature",
          worktreePath: worktree,
          archivedAt: at(-DAY_MS),
        }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a worktree for a live session in a missing folder under its stored alias", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
        yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
        fixture.setThreads([shell({ branch: "feature", worktreePath: `${linkedParent}/feature` })]);
        fixture.setOpenSessionCwd(`${linkedParent}/feature/removed-folder`);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, fullStatusCalls, threadBranches } =
          yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* fs.writeFileString(`${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* fs.writeFileString(`${worktree}/.git`, gitFile);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "removed"],
    ["tracked-changes", ".env", "removed"],
    ["any-local-files", "notes.txt", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["any-local-files", "tracked.txt", "kept"],
    ["uncommitted-changes", "tracked.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: outcome === "removed" ? bytes : null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(outcome === "removed" ? bytes : 0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live(
    "discovers trunk without a remote HEAD or tracking ref and removes an integrated worktree",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* command(repo, ["update-ref", "-d", "refs/remotes/origin/trunk"]);
          expect((yield* command(repo, ["for-each-ref", "refs/remotes/origin"])).stdout).toBe("");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "removed",
            reason: "No commits beyond the default branch",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "keeps worktree commits present on nondefault main but absent from advertised trunk",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          yield* command(repo, ["push", "origin", "feature:main"]);
          expect(
            (yield* command(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]).pipe(Effect.exit))
              ._tag,
          ).toBe("Failure");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has commits beyond the default branch",
          });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("unmerged work\n");
        }),
      ),
  );
  it.live("keeps the worktree when the remote default is unavailable even if main exists", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "trunk"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        // The remote HEAD names an unborn trunk; main exists but is not its default.
        yield* command(repo, ["push", "origin", "main"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Default branch is unavailable",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live("fetches a failing default branch once per sweep and names the broken local ref", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads, setStoredWorktreePaths } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
        const second = `${worktree}-2`;
        yield* command(repo, ["worktree", "add", "-b", "feature-2", second]);
        setStoredWorktreePaths([worktree, second]);
        setThreads([
          shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          shell({
            id: ThreadId.make("thread-2"),
            branch: "feature-2",
            worktreePath: second,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "remote only"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["reset", "--hard", "HEAD~1"]);
        yield* command(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        const trackingRef = yield* fs.readFileString(`${repo}/.git/refs/remotes/origin/main`);
        yield* fs.writeFileString(`${repo}/.git/refs/remotes/origin/main 2`, trackingRef);
        const fetchLog = `${remote}/fetches.log`;
        const uploadPack = `${remote}/upload-pack.sh`;
        yield* fs.writeFileString(
          uploadPack,
          `#!/bin/sh\necho fetch >> '${fetchLog}'\nexec git-upload-pack "$@"\n`,
        );
        yield* fs.chmod(uploadPack, 0o755);
        yield* command(repo, ["config", "remote.origin.uploadpack", uploadPack]);

        const report = yield* service.runNow;
        expect((yield* fs.readFileString(fetchLog)).trim().split("\n")).toHaveLength(1);
        expect(report.entries).toHaveLength(2);
        for (const entry of report.entries) {
          expect(entry.outcome).not.toBe("removed");
          expect(entry.reason).toContain("broken local ref");
        }
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.exists(second)).toBe(true);
      }),
    ),
  );
  it.live("preserves tracked edits written after the final status check", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        fixture.editBeforeRemoval();
        yield* fixture.fs.writeFileString(`${fixture.worktree}/notes.txt`, "untracked\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
          "late edit\n",
        );
        expect(yield* fixture.fs.exists(`${fixture.worktree}/notes.txt`)).toBe(false);
      }),
    ),
  );
  it.live("caps entries while preserving totals and prioritizing removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture();
        const threads = [];
        for (let i = 0; i < 205; i++) {
          const worktreePath = `${worktree}-${i}`;
          yield* fs.makeDirectory(worktreePath);
          threads.push(
            shell({
              id: ThreadId.make(`thread-${i + 2}`),
              branch: "feature",
              worktreePath,
              status: "running",
            }),
          );
        }
        threads.push(shell({ branch: "feature", worktreePath: worktree }));
        setThreads(threads);
        const report = yield* service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.omittedCount).toBe(6);
        expect(report.counts).toEqual({ removed: 1, kept: 205, failed: 0 });
        expect(report.entries[0]?.outcome).toBe("removed");
        expect(report.entries[0]?.bytes).toBeGreaterThan(0);
        expect(report.bytesFreed).toBe(report.entries[0]?.bytes);
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  // macOS and Windows file systems reject names that are not valid UTF-8.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps hidden edits to files whose names are not valid UTF-8",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const git = yield* GitVcsDriver.GitVcsDriver;
          // Git unquotes C-quoted paths on stdin, which reaches a name a JS string cannot.
          const quoted = '"bad-\\377.txt"';
          const stdin = (args: string[], input: string) =>
            git.execute({ operation: "cleanup-test", cwd: worktree, args, stdin: input });
          const blob = (content: string) =>
            stdin(["hash-object", "-w", "--stdin"], content).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          const original = yield* blob("original\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${original}\t${quoted}\n`);
          yield* stdin(["checkout-index", "--stdin"], `${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "bad name"]);
          // The committed content moves on while the file on disk keeps the other version.
          const edited = yield* blob("edited\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${edited}\t${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "edit"]);
          yield* stdin(["update-index", "--assume-unchanged", "--stdin"], `${quoted}\n`);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect((yield* fs.readDirectory(worktree)).some((name) => name.startsWith("bad-"))).toBe(
            true,
          );
        }),
      ),
  );
  it.live("removes worktrees whose flagged files are unchanged or outside a sparse checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["update-index", "--skip-worktree", "tracked.txt"]);
        yield* fs.remove(`${worktree}/tracked.txt`);
        yield* command(worktree, ["update-index", "--assume-unchanged", ".gitignore"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([
    ["missing", "symlink"],
    ["tracked.txt", "symlink"],
    ["missing", "file"],
    ["tracked.txt", "file"],
  ] as const)("compares flagged tracked symlinks by target (%s as a %s)", ([target, kind]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* fs.symlink("tracked.txt", `${worktree}/link`);
        yield* command(worktree, ["add", "link"]);
        yield* command(worktree, ["commit", "-m", "link"]);
        yield* command(worktree, ["update-index", "--assume-unchanged", "link"]);
        yield* fs.remove(`${worktree}/link`);
        // Without core.symlinks, Git checks a link out as a regular file holding its target.
        if (kind === "file") {
          yield* command(worktree, ["config", "core.symlinks", "false"]);
          yield* fs.writeFileString(`${worktree}/link`, target);
        } else yield* fs.symlink(target, `${worktree}/link`);
        expect((yield* service.runNow).entries[0]).toMatchObject(
          target === "missing"
            ? { outcome: "kept", reason: expect.stringContaining("(link)") }
            : { outcome: "removed" },
        );
      }),
    ),
  );
  it.live.each([
    ["uncommitted-changes", "untracked", "Local changes exceed the inspection limit"],
    ["any-local-files", "ignored", "Ignored files exceed the inspection limit"],
  ] as const)(
    "keeps a worktree under %s when its %s file listing exceeds the inspection limit",
    ([policy, kind, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
          setPolicy(policy);
          const files = Array.from({ length: 3000 }, (_, i) =>
            kind === "untracked"
              ? `${worktree}/many/untracked-file-with-a-long-name-${i}.txt`
              : `${worktree}/many/ignored-directory-with-a-long-name-${i}/.env`,
          );
          yield* fs.makeDirectory(`${worktree}/many`);
          yield* Effect.forEach(
            files,
            (file) =>
              Effect.gen(function* () {
                if (kind === "ignored") yield* fs.makeDirectory(file.slice(0, -"/.env".length));
                yield* fs.writeFileString(file, "local\n");
              }),
            { concurrency: 64, discard: true },
          );
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept", reason });
          expect(yield* fs.exists(files[0]!)).toBe(true);
        }),
      ),
  );
  it.live("serializes concurrent requests and returns each run's report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* Effect.all([service.runNow, service.runNow], {
          concurrency: "unbounded",
        });
        yield* service.drain;
        expect(
          reports.flatMap((report) => report.entries).filter((entry) => entry.kind === "worktree"),
        ).toMatchObject([{ outcome: "removed" }]);
        expect(yield* service.latestReport).toEqual(reports[1]);
      }),
    ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        for (const name of ["one.png", "two.webm"]) {
          const file = config.browserArtifactsDir + "/" + name;
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        for (const name of ["server.log.1", "server.log.2", "server.log"]) {
          const file = config.logsDir + "/" + name;
          yield* fs.writeFileString(file, "log");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: 14,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: 6,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(20);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.exists(config.logsDir + "/server.log")).toBe(true);
        expect(yield* fs.exists(config.logsDir + "/server.log.1")).toBe(false);
        expect(yield* fs.exists(config.logsDir + "/server.log.2")).toBe(false);
      }),
    ),
  );
  it.live.each([
    { kind: "logs", name: "server.log.1", label: "rotated logs" },
    { kind: "browser-artifacts", name: "capture.png", label: "browser artifacts" },
  ] as const)("skips dangling symlinks during $kind cleanup", ({ kind, name, label }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        const directory = kind === "logs" ? `${config.logsDir}/nested` : config.browserArtifactsDir;
        yield* fs.makeDirectory(directory, { recursive: true });
        const expired = `${directory}/${name}`;
        const dangling = `${directory}/00-dangling-${name}`;
        const linked = `${directory}/01-linked-${name}`;
        yield* fs.symlink("missing", dangling);
        yield* fs.symlink(directory, linked);
        yield* fs.writeFileString(expired, "expired");
        yield* fs.utimes(expired, 1, 1);

        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === kind)).toMatchObject([
          { outcome: "removed", reason: `Removed 1 ${label}`, files: 1, bytes: 7 },
        ]);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
          `00-dangling-${name}`,
          `01-linked-${name}`,
        ]);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated logs" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("keeps external rotated logs when a scanned directory is replaced by a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const nested = `${yield* fs.realPath(config.logsDir)}/nested`;
        const outside = yield* fs.makeTempDirectoryScoped();
        const expired = `${outside}/server.log.1`;
        yield* fs.makeDirectory(nested);
        yield* fs.writeFileString(expired, "external log");
        yield* fs.utimes(expired, 1, 1);

        const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === nested) {
                  yield* fs.rename(nested, `${nested}-original`);
                  yield* fs.symlink(outside, nested);
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        disable();
        enableFiles();
        const report = yield* service.runNow;
        expect(yield* fs.exists(expired)).toBe(true);
        expect(report.entries.find((entry) => entry.kind === "logs")).toMatchObject({
          outcome: "kept",
          reason: "No expired files",
        });
      }),
    ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a task folder when settings change after its checks began", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Effect.sync(() => {
              fixture.setSettings({ autoResumeLimitedThreads: true });
              return {
                root: fixture.worktree,
                projectId: ProjectId.make("project-1"),
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath: fixture.worktree,
                projectIsWorktree: true,
                repositories: [],
              };
            }),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect("keeps a task folder's checkout when settings change while it is measured", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: (input) =>
            Effect.gen(function* () {
              const verdict = yield* input.inspect!({
                worktreePath: fixture.worktree,
                repositoryPath: fixture.repo,
              });
              return {
                removed: [],
                kept:
                  verdict.keep === null ? [] : [{ path: fixture.worktree, reason: verdict.keep }],
              };
            }),
        });
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setSettings({ autoResumeLimitedThreads: true });
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
      }),
    ),
  );
  it.effect.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

it.effect("keeps saved usage data when removing a settled checkout", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeSettledAfterDays: 0 },
      });
      fixture.setThreads([
        shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
      ]);
      yield* fixture.fs.makeDirectory(fixture.config.stateDir, { recursive: true });
      const cachePath = `${fixture.config.stateDir}/${SCAN_CACHE_FILE_NAME}`;
      const savedUsage = JSON.stringify({ tokens: 12345, cost: 1.25 });
      yield* fixture.fs.writeFileString(cachePath, savedUsage);
      expect((yield* fixture.service.runNow).counts.removed).toBe(1);
      expect(yield* fixture.fs.readFileString(cachePath)).toBe(savedUsage);
    }),
  ),
);

describe("Skills maintenance gate (S2-C4 part 4)", () => {
  const SKILLS_ENV_ID = EnvironmentId.make("env-c4-maint-gate");
  const SKILLS_PROJECT_ID = ProjectId.make("project-c4-maint-1");
  const SKILLS_SESSION: SkillTarget.SkillMutationSession = {
    sessionId: AuthSessionId.make("session-c4-maint"),
    scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
    authority: "ordinary",
  };
  const SKILLS_AT = "2026-06-01T12:00:00.000Z";

  const createSkillsMaintenanceFixture = Effect.fn(
    "StorageCleanupTest.createSkillsMaintenanceFixture",
  )(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseGit = yield* GitVcsDriver.GitVcsDriver;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-c4-maint-gate-" }),
    );
    const home = path.join(root, "home");
    const baseDir = path.join(root, "t3");
    const worktreesDir = path.join(baseDir, "worktrees");
    const repo = path.join(root, "repo");
    const dbPath = path.join(root, "statev2.sqlite");

    yield* fs.makeDirectory(path.join(home, ".agents", "skills"), { recursive: true });
    yield* fs.makeDirectory(worktreesDir, { recursive: true });
    yield* fs.makeDirectory(repo, { recursive: true });

    const runGit = (cwd: string, args: ReadonlyArray<string>) =>
      baseGit.execute({ operation: "skills-maint-test", cwd, args });

    yield* runGit(repo, ["init", "-b", "main"]);
    yield* runGit(repo, ["config", "user.email", "cleanup@example.test"]);
    yield* runGit(repo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(path.join(repo, "README.md"), "# maint fixture\n");
    yield* runGit(repo, ["add", "."]);
    yield* runGit(repo, ["commit", "-m", "initial"]);

    const projects = new Map<ProjectId, ProjectStore.ProjectRow>([
      [
        SKILLS_PROJECT_ID,
        {
          projectId: SKILLS_PROJECT_ID,
          title: "Skills Maintenance Project",
          hasCustomTitle: false,
          workspaceRoot: repo,
          trackedFolders: [],
          defaultModelSelection: null,
          defaultThreadEnvMode: "local",
          autoPull: false,
          scripts: [],
          projectIcon: null,
          faviconPath: null,
          createdAt: SKILLS_AT,
          updatedAt: SKILLS_AT,
          deletedAt: null,
          pinnedAt: null,
          archivedAt: null,
        },
      ],
    ]);

    let threads: OrchestrationV2ThreadShell[] = [];
    let settings: import("@t3tools/contracts").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup: {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: 0,
        worktreeOnDelete: true,
        worktreeKeepWhen: "uncommitted-changes",
      },
    };
    let taskFoldersService: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let pkgCounter = 0;

    const addWorktree = Effect.fnUntraced(function* (
      name: string,
      threadId: ThreadId,
      options?: { readonly createAgentsDir?: boolean },
    ) {
      const wtPath = path.join(worktreesDir, name);
      yield* runGit(repo, ["worktree", "add", "-b", `wt-${name}`, wtPath]);
      if (options?.createAgentsDir) {
        yield* fs.makeDirectory(path.join(wtPath, ".agents", "skills"), { recursive: true });
      }
      const threadShell = shell({
        id: threadId,
        projectId: SKILLS_PROJECT_ID,
        title: `Thread ${name}`,
        branch: `wt-${name}`,
        worktreePath: wtPath,
        settledAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
      });
      threads = [...threads.filter((t) => t.id !== threadId), threadShell];
      return { wtPath, threadShell };
    });

    const toAppThread = (t: OrchestrationV2ThreadShell): OrchestrationV2AppThread =>
      ({
        id: t.id,
        projectId: t.projectId,
        worktreePath: t.worktreePath,
        deletedAt: t.deletedAt === null ? null : DateTime.formatIso(t.deletedAt),
        title: t.title,
        branch: t.branch,
      }) as unknown as OrchestrationV2AppThread;

    const buildRuntimeLayer = (layerOptions?: {
      readonly workerConfig?: Context.Service.Shape<typeof SkillWorker.SkillMutationWorkerConfig>;
      readonly wrapWorker?: (
        base: SkillWorker.SkillMutationWorker["Service"],
      ) => SkillWorker.SkillMutationWorker["Service"];
      readonly wrapJournal?: (
        base: SkillJournal.SkillOperationJournal["Service"],
      ) => SkillJournal.SkillOperationJournal["Service"];
      readonly wrapExecutor?: (
        base: SkillExecutor.SkillOperationExecutor["Service"],
      ) => SkillExecutor.SkillOperationExecutor["Service"];
      readonly wrapGit?: (
        base: GitVcsDriver.GitVcsDriver["Service"],
      ) => GitVcsDriver.GitVcsDriver["Service"];
      readonly wrapFs?: (base: FileSystem.FileSystem) => FileSystem.FileSystem;
      readonly platform?: NodeJS.Platform;
      readonly architecture?: NodeJS.Architecture;
    }) => {
      const sqlite = NodeSqliteClient.layer({ filename: dbPath }).pipe(
        Layer.tap((ctx) =>
          Effect.gen(function* () {
            const sql = Context.get(ctx, SqlClient.SqlClient);
            yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
            yield* runMigrations().pipe(Effect.provideService(SqlClient.SqlClient, sql));
            yield* sql`
              INSERT OR REPLACE INTO projection_projects (
                project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
              ) VALUES (
                ${SKILLS_PROJECT_ID}, 'Skills Maintenance Project', ${repo}, '[]',
                ${SKILLS_AT}, ${SKILLS_AT}, ${projects.get(SKILLS_PROJECT_ID)?.deletedAt ?? null}
              )
            `;
          }),
        ),
      );

      const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
        get: (id: ProjectId) =>
          Effect.sync(() => {
            const found = projects.get(id);
            return found ? Option.some(found) : Option.none();
          }),
        list: (options?: { readonly includeDeleted?: boolean }) =>
          Effect.sync(() =>
            [...projects.values()].filter(
              (project) => options?.includeDeleted === true || project.deletedAt === null,
            ),
          ),
        listShells: () =>
          Effect.sync(() =>
            [...projects.values()]
              .filter((project) => project.deletedAt === null)
              .map((project) => ({ id: project.projectId, workspaceRoot: project.workspaceRoot })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]);

      const projectionStoreLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        findThread: (id: ThreadId) =>
          Effect.sync(() => {
            const found = threads.find((t) => t.id === id);
            return found ? toAppThread(found) : null;
          }),
        getThreadShell: (id: ThreadId) =>
          Effect.sync(() => threads.find((t) => t.id === id) ?? null),
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            const visible = threads.filter((t) => t.deletedAt === null);
            return {
              threads:
                input?.location === "archive" ? [] : visible.filter((t) => t.archivedAt === null),
              archivedThreads:
                input?.location === "active" ? [] : visible.filter((t) => t.archivedAt !== null),
            };
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((t) =>
              t.deletedAt === null &&
              (input?.includeArchived === true || t.archivedAt === null) &&
              t.worktreePath !== null
                ? [{ threadId: t.id, worktreePath: t.worktreePath }]
                : [],
            ),
          ),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

      const taskFolderStoreLayer = Layer.succeed(TaskFolderStore, {
        findContaining: () => Effect.succeed(null),
      } as unknown as TaskFolderStore["Service"]);

      const baseWorkerLayer = layerOptions?.workerConfig
        ? SkillWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(SkillWorker.SkillMutationWorkerConfig, layerOptions.workerConfig),
            ),
          )
        : SkillWorker.layer;
      const workerLayer = layerOptions?.wrapWorker
        ? Layer.effect(
            SkillWorker.SkillMutationWorker,
            Effect.map(SkillWorker.SkillMutationWorker, layerOptions.wrapWorker),
          ).pipe(Layer.provide(baseWorkerLayer))
        : baseWorkerLayer;

      const journalLayer = layerOptions?.wrapJournal
        ? Layer.effect(
            SkillJournal.SkillOperationJournal,
            Effect.map(SkillJournal.SkillOperationJournal, layerOptions.wrapJournal),
          ).pipe(Layer.provide(SkillJournal.layer))
        : SkillJournal.layer;

      const lowerCore = Layer.mergeAll(
        journalLayer,
        SkillReviews.layer,
        workerLayer,
        SkillTarget.layer,
        Excludes.layer,
        SkillPlacementStore.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(projectStoreLayer, projectionStoreLayer, taskFolderStoreLayer),
        ),
      );

      const startupConfig = Layer.effect(
        SkillStartup.SkillOperationExecutorConfig,
        Effect.gen(function* () {
          const combinedObserver = yield* makeCombinedCopyStartupObserver;
          return {
            startupInspectors: {
              "install-copy": combinedObserver,
              update: combinedObserver,
              "remove-copy": combinedObserver,
            },
          };
        }),
      );

      const baseExecutorLayer = SkillExecutor.layer.pipe(
        Layer.provideMerge(SkillStartup.layer),
        Layer.provide(startupConfig),
        Layer.provideMerge(lowerCore),
      );
      const executorLayer = layerOptions?.wrapExecutor
        ? Layer.effect(
            SkillExecutor.SkillOperationExecutor,
            Effect.map(SkillExecutor.SkillOperationExecutor, layerOptions.wrapExecutor),
          ).pipe(Layer.provideMerge(baseExecutorLayer))
        : baseExecutorLayer;

      const placementsLayer = SkillPlacements.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(executorLayer, PackageLibrary.layer)),
      );

      const gitLayer = layerOptions?.wrapGit
        ? Layer.effect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, layerOptions.wrapGit),
          ).pipe(Layer.provide(GitVcsDriver.layer))
        : GitVcsDriver.layer;

      const cleanupDeps = Layer.mergeAll(
        Layer.succeed(Settings.ServerSettingsService, {
          getSettings: Effect.sync(() => settings),
          subscribeChanges: Effect.succeed(Stream.empty),
        } as unknown as Settings.ServerSettingsService["Service"]),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getShellSnapshot: () =>
            Effect.sync(() => ({
              threads: threads.filter((t) => t.deletedAt === null),
              archivedThreads: [],
            })),
          dispatch: () => Effect.succeed({ sequence: 0, storedEvents: [] }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.effect(
          GitWorkflowService.GitWorkflowService,
          Effect.map(
            GitVcsDriver.GitVcsDriver,
            (driver) =>
              ({
                currentBranch: (cwd: string) =>
                  driver
                    .execute({
                      operation: "maint-test-branch",
                      cwd,
                      args: ["branch", "--show-current"],
                    })
                    .pipe(Effect.map((r) => r.stdout.trim() || null)),
              }) as unknown as GitWorkflowService.GitWorkflowService["Service"],
          ),
        ),
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
          isLive: () => Effect.succeed(false),
        } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
        Layer.succeed(Orchestrator.OrchestratorV2, {
          streamDomainEvents: Stream.empty,
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Layer.succeed(GitManager.GitManager, {
          invalidateStatus: () => Effect.void,
        } as unknown as GitManager.GitManager["Service"]),
        Layer.succeed(TerminalManager.TerminalManager, {
          subscribeMetadata: () => Effect.succeed(() => {}),
        } as unknown as TerminalManager.TerminalManager["Service"]),
        Layer.succeed(ServerActivation, Effect.never),
        Layer.succeed(TaskFolders.TaskFolders, {
          find: (target: string) => taskFoldersService.find(target),
          remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
            taskFoldersService.remove(input),
        } as unknown as TaskFolders.TaskFolders["Service"]),
      );

      const storageCleanupLayer = StorageCleanup.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(placementsLayer, cleanupDeps).pipe(Layer.provideMerge(gitLayer)),
        ),
      );

      const basePlatform = layerOptions?.wrapFs
        ? Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, layerOptions.wrapFs),
          ).pipe(Layer.provideMerge(NodeServices.layer))
        : NodeServices.layer;

      const platformLayer = Layer.mergeAll(
        ServerConfig.layerTest(repo, baseDir),
        Layer.succeed(HostProcess.HomeDirectory, home),
        ...(layerOptions?.platform !== undefined
          ? [Layer.succeed(HostProcess.Platform, layerOptions.platform)]
          : []),
        ...(layerOptions?.architecture !== undefined
          ? [Layer.succeed(HostProcess.Architecture, layerOptions.architecture)]
          : []),
        VcsProcess.layer,
        NodeCrypto.layer,
      ).pipe(Layer.provideMerge(basePlatform));

      return storageCleanupLayer.pipe(
        Layer.provideMerge(sqlite),
        Layer.provideMerge(platformLayer),
      );
    };

    const importSkillPackage = (spec: {
      readonly packageId: string;
      readonly componentId: string;
      readonly skillMd: string;
      readonly supportFiles?: ReadonlyArray<{ readonly path: string; readonly bytes: string }>;
    }) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        pkgCounter += 1;
        const srcDir = path.join(root, `pkg-src-${pkgCounter}`);
        const skillDir = path.join(srcDir, "skills", spec.componentId);
        NodeFS.mkdirSync(skillDir, { recursive: true });
        NodeFS.writeFileSync(path.join(skillDir, "SKILL.md"), spec.skillMd);
        for (const file of spec.supportFiles ?? []) {
          const full = path.join(skillDir, file.path);
          NodeFS.mkdirSync(path.dirname(full), { recursive: true });
          NodeFS.writeFileSync(full, file.bytes);
        }
        NodeFS.writeFileSync(
          path.join(srcDir, "t3-package.json"),
          JSON.stringify({
            schemaVersion: 1,
            packageId: spec.packageId,
            version: "1.0.0",
            components: [
              { id: spec.componentId, kind: "skill", path: `skills/${spec.componentId}` },
            ],
          }),
        );
        const imported = yield* library.importDirectory({ sourcePath: srcDir });
        return {
          packageId: imported.revision.packageId as LibraryPackageId,
          revisionId: imported.revision.revisionId as LibraryRevisionId,
          componentId: spec.componentId as LibraryComponentId,
        };
      });

    const installSkillCopy = (input: {
      readonly threadId: ThreadId;
      readonly leaf: string;
      readonly ref: {
        readonly packageId: LibraryPackageId;
        readonly revisionId: LibraryRevisionId;
        readonly componentId: LibraryComponentId;
      };
      readonly requestId: string;
    }) =>
      Effect.gen(function* () {
        const placements = yield* SkillPlacements;
        const preview = yield* placements.previewCopyInstall({
          session: SKILLS_SESSION,
          environmentId: SKILLS_ENV_ID,
          destination: {
            kind: "checkout",
            projectId: SKILLS_PROJECT_ID,
            threadId: input.threadId,
          },
          leaf: input.leaf,
          ref: input.ref,
        });
        expect(preview).toMatchObject({ status: "ready" });
        if (preview.status !== "ready") throw new Error("install preview refused");
        const applied = yield* placements.applyCopyInstall({
          session: SKILLS_SESSION,
          environmentId: SKILLS_ENV_ID,
          reviewId: preview.reviewId,
          requestId: SkillOperationRequestId.make(input.requestId),
        });
        expect(applied.operation.status).toBe("applied");
        const store = yield* SkillPlacementStore;
        const foundOpt = yield* store.findPlacementByLastOperationId(applied.operation.opId);
        expect(Option.isSome(foundOpt)).toBe(true);
        return {
          opId: applied.operation.opId,
          placementId: Option.getOrThrow(foundOpt).placement.placementId,
        };
      });

    return {
      fs,
      path,
      root,
      repo,
      worktreesDir,
      dbPath,
      projects,
      addWorktree,
      runGit,
      setThreads: (next: OrchestrationV2ThreadShell[]) => {
        threads = next;
      },
      getThreads: () => threads,
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      setTaskFolders: (svc: typeof taskFoldersService) => {
        taskFoldersService = svc;
      },
      buildRuntimeLayer,
      importSkillPackage,
      installSkillCopy,
    };
  });

  const skillsTestBaseLayer = cleanupTestLayer;

  it.live(
    "keeps while startup is pending or a Skills op is running, refuses incoming Skills ops with busy while cleanup holds the permit, and acquires workspace lease before permit",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        const threadA = ThreadId.make("thread-maint-busy-a");
        const threadB = ThreadId.make("thread-maint-busy-b");
        const { wtPath: wtA } = yield* fx.addWorktree("busy-a", threadA, { createAgentsDir: true });
        const { wtPath: wtB } = yield* fx.addWorktree("busy-b", threadB, { createAgentsDir: true });

        const publishEntered = yield* Deferred.make<void>();
        const releasePublish = yield* Deferred.make<void>();
        let pauseNextPublish = false;

        const removeEntered = yield* Deferred.make<void>();
        const releaseRemove = yield* Deferred.make<void>();
        let pauseNextWorktreeRemove = false;

        const orderLog: string[] = [];
        let recordOrder = false;

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const executor = yield* SkillExecutor.SkillOperationExecutor;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          const reviews = yield* SkillReviews.SkillOperationReviews;

          // 1. Before startup is ready, cleanup keeps both checkouts with unavailable reason.
          const beforeReady = yield* cleanup.runNow;
          expect(beforeReady.counts.removed).toBe(0);
          expect(beforeReady.entries.find((e) => e.path === wtA)).toMatchObject({
            outcome: "kept",
            reason: "Skills safety state could not be verified",
          });
          expect(NodeFS.existsSync(wtA)).toBe(true);
          expect(NodeFS.existsSync(wtB)).toBe(true);

          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const pkgRef = yield* fx.importSkillPackage({
            packageId: "pkg-busy-demo",
            componentId: "busy-demo",
            skillMd: "---\nname: busy-demo\ndescription: busy\n---\n# busy\n",
          });

          // 2. While a real Skills Copy install is running, cleanup returns immediately with kept/busy.
          const previewA = yield* placements.previewCopyInstall({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            destination: { kind: "checkout", projectId: SKILLS_PROJECT_ID, threadId: threadA },
            leaf: "busy-demo",
            ref: pkgRef,
          });
          expect(previewA.status).toBe("ready");
          if (previewA.status !== "ready") return;

          pauseNextPublish = true;
          const installFiber = yield* Effect.forkChild(
            placements.applyCopyInstall({
              session: SKILLS_SESSION,
              environmentId: SKILLS_ENV_ID,
              reviewId: previewA.reviewId,
              requestId: SkillOperationRequestId.make("req-maint-busy-install"),
            }),
          );
          yield* Deferred.await(publishEntered);

          const duringOpReport = yield* cleanup.runNow;
          expect(duringOpReport.counts.removed).toBe(0);
          expect(duringOpReport.entries.find((e) => e.path === wtA)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation is in progress",
          });
          expect(duringOpReport.entries.find((e) => e.path === wtB)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation is in progress",
          });
          expect(NodeFS.existsSync(wtA)).toBe(true);
          expect(NodeFS.existsSync(wtB)).toBe(true);

          yield* Deferred.succeed(releasePublish, undefined);
          const installResult = yield* Fiber.join(installFiber);
          expect(installResult.operation.status).toBe("applied");

          // 3. Lock order (withWorkspaceLease before withMaintenancePermit) + incoming Skills op gets
          //    typed busy while cleanup holds the permit and keeps its review unspent.
          // Only target wtB for removal so wtA remains for the incoming Skills operation.
          fx.setThreads(fx.getThreads().filter((t) => t.id === threadB));
          // Prepare a review for an incoming Copy install on wtA (keep threadA visible to SkillTarget via preview).
          fx.setThreads([
            ...fx.getThreads(),
            shell({
              id: threadA,
              projectId: SKILLS_PROJECT_ID,
              title: "Thread busy-a",
              branch: "wt-busy-a",
              worktreePath: wtA,
              // Not settled -> cleanup skips wtA and only removes wtB.
              settledAt: null,
              updatedAt: DateTime.makeUnsafe(Date.parse("2026-12-03T00:00:00.000Z")),
            }),
          ]);
          const incomingPreview = yield* placements.previewCopyInstall({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            destination: { kind: "checkout", projectId: SKILLS_PROJECT_ID, threadId: threadA },
            leaf: "second-skill",
            ref: pkgRef,
          });
          expect(incomingPreview.status).toBe("ready");
          if (incomingPreview.status !== "ready") return;

          // Hold wtB's workspace lease externally before starting cleanup: cleanup must NOT take
          // the maintenance permit while waiting on the workspace lease.
          const leaseHeld = yield* Deferred.make<void>();
          const releaseExternalLease = yield* Deferred.make<void>();
          const externalLeaseFiber = yield* Effect.forkChild(
            withWorkspaceLease(
              wtB,
              Effect.gen(function* () {
                orderLog.push("external-lease:acquired");
                yield* Deferred.succeed(leaseHeld, undefined);
                yield* Deferred.await(releaseExternalLease);
                orderLog.push("external-lease:released");
              }),
            ),
          );
          yield* Deferred.await(leaseHeld);

          pauseNextWorktreeRemove = true;
          recordOrder = true;
          const cleanupFiber = yield* Effect.forkChild(cleanup.runNow);

          // While external workspace lease is held, executor permit is still free (no reverse lock order).
          const probeWhileLeaseHeld = yield* executor.withMaintenancePermit(
            Effect.sync(() => {
              orderLog.push("probe:inside-permit");
              return "free-while-waiting-on-lease";
            }),
          );
          expect(probeWhileLeaseHeld).toEqual({
            kind: "acquired",
            value: "free-while-waiting-on-lease",
          });

          // Release external lease -> cleanup enters withWorkspaceLease -> acquires maintenance permit -> pauses in git worktree remove.
          yield* Deferred.succeed(releaseExternalLease, undefined);
          yield* Fiber.join(externalLeaseFiber);
          yield* Deferred.await(removeEntered);

          // Incoming real Skills operation gets typed busy immediately and does NOT spend its review.
          const busyErr = yield* Effect.flip(
            placements.applyCopyInstall({
              session: SKILLS_SESSION,
              environmentId: SKILLS_ENV_ID,
              reviewId: incomingPreview.reviewId,
              requestId: SkillOperationRequestId.make("req-maint-during-cleanup"),
            }),
          );
          expect(busyErr.reason).toBe("busy");
          const stillUnspent = yield* reviews
            .peek(incomingPreview.reviewId, {
              environmentId: SKILLS_ENV_ID,
              sessionId: SKILLS_SESSION.sessionId,
              authority: SKILLS_SESSION.authority,
              scopes: SKILLS_SESSION.scopes,
              operationClass: "filesystem",
            })
            .pipe(Effect.exit);
          expect(Exit.isSuccess(stillUnspent)).toBe(true);

          // Release cleanup -> wtB removed, permit released, and the unspent review now succeeds!
          yield* Deferred.succeed(releaseRemove, undefined);
          const cleanupReport = yield* Fiber.join(cleanupFiber);
          recordOrder = false;
          expect(cleanupReport.entries.find((e) => e.path === wtB)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(wtB)).toBe(false);

          expect(orderLog).toEqual([
            "external-lease:acquired",
            "permit:enter",
            "probe:inside-permit",
            "permit:exit",
            "external-lease:released",
            "permit:enter",
            "git:worktree-remove",
            "permit:exit",
          ]);

          const afterCleanupInstall = yield* placements.applyCopyInstall({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            reviewId: incomingPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-during-cleanup"),
          });
          expect(afterCleanupInstall.operation.status).toBe("applied");
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                publishCopy: (proof, expected, opId, plan) =>
                  Effect.gen(function* () {
                    if (pauseNextPublish) {
                      pauseNextPublish = false;
                      yield* Deferred.succeed(publishEntered, undefined);
                      yield* Deferred.await(releasePublish);
                    }
                    return yield* base.publishCopy(proof, expected, opId, plan);
                  }),
              }),
              wrapExecutor: (base) => ({
                ...base,
                withMaintenancePermit: (effect) =>
                  base.withMaintenancePermit(
                    Effect.gen(function* () {
                      const active = recordOrder;
                      if (active) orderLog.push("permit:enter");
                      return yield* effect.pipe(
                        Effect.ensuring(
                          Effect.sync(() => {
                            if (active) orderLog.push("permit:exit");
                          }),
                        ),
                      );
                    }),
                  ),
              }),
              wrapGit: (base) => ({
                ...base,
                execute: (input) =>
                  Effect.gen(function* () {
                    if (
                      pauseNextWorktreeRemove &&
                      input.args.includes("worktree") &&
                      input.args.includes("remove")
                    ) {
                      pauseNextWorktreeRemove = false;
                      orderLog.push("git:worktree-remove");
                      yield* Deferred.succeed(removeEntered, undefined);
                      yield* Deferred.await(releaseRemove);
                    }
                    return yield* base.execute(input);
                  }),
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "keeps checkouts with repair-required intact quarantine, mid-discard partial quarantine, and pending repair child under both default and tracked-changes policies",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        const executable = yield* HostProcess.ExecutablePath;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        const threadIntact = ThreadId.make("thread-maint-intact");
        const { wtPath: wtIntact } = yield* fx.addWorktree("intact", threadIntact, {
          createAgentsDir: true,
        });

        let failDiscard = false;
        let destructiveGitCalls = 0;

        // Part A: Intact quarantine + pending repair child.
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* SkillJournal.SkillOperationJournal;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const pkgRef = yield* fx.importSkillPackage({
            packageId: "pkg-intact-quarantine",
            componentId: "intact-demo",
            skillMd: "---\nname: intact-demo\ndescription: intact\n---\n# intact\n",
            supportFiles: [{ path: "notes/data.txt", bytes: "precious-bytes\n" }],
          });
          const installed = yield* fx.installSkillCopy({
            threadId: threadIntact,
            leaf: "intact-demo",
            ref: pkgRef,
            requestId: "req-maint-intact-install",
          });

          const remPrev = yield* placements.previewCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            placementId: installed.placementId,
          });
          expect(remPrev.status).toBe("ready");
          if (remPrev.status !== "ready") return;

          failDiscard = true;
          const remRes = yield* placements.applyCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-intact-remove"),
          });
          failDiscard = false;
          expect(remRes.operation.status).toBe("repair-required");

          const quarantineDir = fx.path.join(
            wtIntact,
            `.t3-skill-quarantine-${remRes.operation.opId}`,
          );
          expect(NodeFS.existsSync(quarantineDir)).toBe(true);
          expect(
            NodeFS.readFileSync(fx.path.join(quarantineDir, "notes", "data.txt"), "utf8"),
          ).toBe("precious-bytes\n");

          // Verify git status is clean (quarantine is excluded by .git/info/exclude).
          const status = yield* fx.runGit(wtIntact, ["status", "--porcelain=v1"]);
          expect(status.stdout.trim()).toBe("");

          // Under default ("uncommitted-changes") AND "tracked-changes", cleanup keeps with repair reason.
          for (const policy of ["uncommitted-changes", "tracked-changes"] as const) {
            fx.setPolicy(policy);
            destructiveGitCalls = 0;
            const report = yield* cleanup.runNow;
            expect(report.counts.removed).toBe(0);
            expect(report.entries.find((e) => e.path === wtIntact)).toMatchObject({
              outcome: "kept",
              reason: "A Skills operation requires repair in this checkout",
            });
            expect(destructiveGitCalls).toBe(0);
            expect(
              NodeFS.readFileSync(fx.path.join(quarantineDir, "notes", "data.txt"), "utf8"),
            ).toBe("precious-bytes\n");
          }

          // Reserve a pending repair child on that repair-required parent -> keeps as active op.
          const wtStat = NodeFS.lstatSync(wtIntact, { bigint: true });
          const rootKeys = buildMaintenanceRootKeys({
            projectId: SKILLS_PROJECT_ID,
            canonicalCheckoutPath: NodeFS.realpathSync(wtIntact),
            boundaryIdentity: { dev: wtStat.dev, ino: wtStat.ino },
          });
          const childRes = yield* journal.reserve(
            {
              issuerSessionId: SKILLS_SESSION.sessionId,
              requestId: SkillOperationRequestId.make("req-maint-pending-repair-child"),
              targetIdentity: SkillOperationTargetIdentity.make("skill:v1:maint-repair-child"),
              kind: "remove-copy",
              preconditionDigest: "a".repeat(64),
              plan: { fixture: "pending-repair-child" },
              steps: [{ preimage: "before", postimage: "after", undo: null }],
            },
            {
              projectId: SKILLS_PROJECT_ID,
              claims: [
                {
                  logicalRootKey: rootKeys.logicalRootKeys[0]!,
                  physicalRootKey: rootKeys.physicalRootKeys[0]!,
                  leafKey: "intact-demo",
                },
              ],
              related: { opId: remRes.operation.opId, purpose: "repair" },
              checkLive: Effect.succeed(true),
            },
          );
          expect(childRes.kind).toBe("reserved");

          destructiveGitCalls = 0;
          const pendingChildReport = yield* cleanup.runNow;
          expect(pendingChildReport.counts.removed).toBe(0);
          expect(pendingChildReport.entries.find((e) => e.path === wtIntact)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation is active in this checkout",
          });
          expect(destructiveGitCalls).toBe(0);
          expect(NodeFS.existsSync(quarantineDir)).toBe(true);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failDiscard && job.op === "discard"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
              wrapGit: (base) => ({
                ...base,
                execute: (input) => {
                  if (
                    (input.args.includes("clean") && input.args.includes("-ffdx")) ||
                    (input.args.includes("worktree") && input.args.includes("remove"))
                  ) {
                    destructiveGitCalls += 1;
                  }
                  return base.execute(input);
                },
              }),
            }),
          ),
        );

        // Part B: Partial quarantine from real child worker exit(42) mid-discard (R-85 / R-92).
        const fxPartial = yield* createSkillsMaintenanceFixture();
        const threadPartial = ThreadId.make("thread-maint-partial");
        const { wtPath: wtPartial } = yield* fxPartial.addWorktree("partial", threadPartial, {
          createAgentsDir: true,
        });
        const markerFlag = fxPartial.path.join(fxPartial.root, "crash-first-unlink.flag");
        const workerMainUrl = NodeURL.pathToFileURL(
          fxPartial.path.resolve(import.meta.dirname, "./skills/skillMutationWorkerMain.ts"),
        ).href;
        const treeNativeUrl = NodeURL.pathToFileURL(
          fxPartial.path.resolve(import.meta.dirname, "./skills/skillTreeNative.ts"),
        ).href;
        let sawMidDiscardCrash = false;
        let partialDestructiveCalls = 0;

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const pkgRef = yield* fxPartial.importSkillPackage({
            packageId: "pkg-partial-quarantine",
            componentId: "partial-demo",
            skillMd: "---\nname: partial-demo\ndescription: partial\n---\n# partial\n",
            supportFiles: [
              { path: "notes/one.txt", bytes: "one\n" },
              { path: "notes/two.txt", bytes: "two\n" },
            ],
          });
          const installed = yield* fxPartial.installSkillCopy({
            threadId: threadPartial,
            leaf: "partial-demo",
            ref: pkgRef,
            requestId: "req-maint-partial-install",
          });

          const remPrev = yield* placements.previewCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            placementId: installed.placementId,
          });
          expect(remPrev.status).toBe("ready");
          if (remPrev.status !== "ready") return;

          NodeFS.writeFileSync(markerFlag, "armed");
          const remRes = yield* placements.applyCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-partial-remove"),
          });
          NodeFS.rmSync(markerFlag, { force: true });

          expect(sawMidDiscardCrash).toBe(true);
          expect(remRes.operation.status).toBe("repair-required");
          const partialDir = fxPartial.path.join(
            wtPartial,
            `.t3-skill-quarantine-${remRes.operation.opId}`,
          );
          expect(NodeFS.existsSync(partialDir)).toBe(true);

          fxPartial.setPolicy("tracked-changes");
          const report = yield* cleanup.runNow;
          expect(report.counts.removed).toBe(0);
          expect(report.entries.find((e) => e.path === wtPartial)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(partialDestructiveCalls).toBe(0);
          expect(NodeFS.existsSync(partialDir)).toBe(true);
        }).pipe(
          Effect.provide(
            fxPartial.buildRuntimeLayer({
              workerConfig: {
                onEvent: (event) => {
                  if (event.type === "exit" && event.code === 42) {
                    sawMidDiscardCrash = true;
                  }
                },
                launch: () => ({
                  command: executable,
                  args: [
                    "--input-type=module",
                    "-e",
                    `import * as fs from "node:fs";
import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)};
import { openSkillTreeNative } from ${JSON.stringify(treeNativeUrl)};
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    return {
      ...library,
      native: {
        ...library.native,
        unlink: (dirFd, name, kind) => {
          library.native.unlink(dirFd, name, kind);
          if (fs.existsSync(${JSON.stringify(markerFlag)})) {
            fs.rmSync(${JSON.stringify(markerFlag)}, { force: true });
            process.exit(42);
          }
        },
      },
    };
  },
});`,
                  ],
                  cwd: "/",
                  env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                }),
              },
              wrapGit: (base) => ({
                ...base,
                execute: (input) => {
                  if (
                    (input.args.includes("clean") && input.args.includes("-ffdx")) ||
                    (input.args.includes("worktree") && input.args.includes("remove"))
                  ) {
                    partialDestructiveCalls += 1;
                  }
                  return base.execute(input);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "keeps checkouts with leftover quarantine, stage, or swap slots even with an empty journal under tracked-changes, and removes once cleared",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        fx.setPolicy("tracked-changes");

        const opHex = "0123456789abcdef0123456789abcdef";
        const cases = [
          {
            name: "quarantine-slot",
            relSlotPath: `.t3-skill-quarantine-${opHex}`,
            createAgentsDir: false,
          },
          {
            name: "stage-slot",
            relSlotPath: `.t3-skill-stage-${opHex}`,
            createAgentsDir: false,
          },
          {
            name: "swap-slot",
            relSlotPath: `.agents/skills/.t3-skill-swap-${opHex}`,
            createAgentsDir: true,
          },
        ] as const;

        let destructiveCalls = 0;

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          for (const testCase of cases) {
            const threadId = ThreadId.make(`thread-leftover-${testCase.name}`);
            const { wtPath } = yield* fx.addWorktree(testCase.name, threadId, {
              createAgentsDir: testCase.createAgentsDir,
            });
            fx.setThreads(fx.getThreads().filter((t) => t.id === threadId));
            const slotDir = fx.path.join(wtPath, testCase.relSlotPath);
            NodeFS.mkdirSync(slotDir, { recursive: true });
            NodeFS.writeFileSync(fx.path.join(slotDir, "SKILL.md"), "# leftover\n");

            destructiveCalls = 0;
            const keptReport = yield* cleanup.runNow;
            expect(keptReport.counts.removed).toBe(0);
            expect(keptReport.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Leftover Skills operation files remain in this checkout",
            });
            expect(destructiveCalls).toBe(0);
            expect(NodeFS.readFileSync(fx.path.join(slotDir, "SKILL.md"), "utf8")).toBe(
              "# leftover\n",
            );

            // Clearing the leftover slot allows the next cleanup pass to remove the worktree.
            NodeFS.rmSync(slotDir, { recursive: true, force: true });
            const removedReport = yield* cleanup.runNow;
            expect(removedReport.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
          }
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapGit: (base) => ({
                ...base,
                execute: (input) => {
                  if (
                    (input.args.includes("clean") && input.args.includes("-ffdx")) ||
                    (input.args.includes("worktree") && input.args.includes("remove"))
                  ) {
                    destructiveCalls += 1;
                  }
                  return base.execute(input);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "fails closed (R-89) on unreadable checkout directories, SQL claim lookup errors, and worker listLeftovers failures, and skips worker on unsupported hosts",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        fx.setPolicy("tracked-changes");
        const threadId = ThreadId.make("thread-maint-r89");
        const { wtPath } = yield* fx.addWorktree("r89", threadId, { createAgentsDir: true });
        const skillsDir = fx.path.join(wtPath, ".agents", "skills");

        let failClaimRead = false;
        let failWorkerLeftovers = false;
        let lockSkillsDirAfterMeasure = false;

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          // 1. SQL claim lookup error -> fail-closed keep.
          failClaimRead = true;
          const sqlErrReport = yield* cleanup.runNow;
          failClaimRead = false;
          expect(sqlErrReport.counts.removed).toBe(0);
          expect(sqlErrReport.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "kept",
            reason: "Skills safety state could not be verified",
          });
          expect(NodeFS.existsSync(wtPath)).toBe(true);

          // 2. Worker listLeftovers error -> fail-closed keep.
          failWorkerLeftovers = true;
          const workerErrReport = yield* cleanup.runNow;
          failWorkerLeftovers = false;
          expect(workerErrReport.counts.removed).toBe(0);
          expect(workerErrReport.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "kept",
            reason: "Skills safety state could not be verified",
          });
          expect(NodeFS.existsSync(wtPath)).toBe(true);

          // 3. Unreadable .agents/skills before cleanup starts -> kept, never deleted.
          yield* Effect.acquireUseRelease(
            Effect.sync(() => NodeFS.chmodSync(skillsDir, 0o000)),
            () =>
              Effect.gen(function* () {
                const report = yield* cleanup.runNow;
                expect(report.counts.removed).toBe(0);
                expect(report.entries.find((e) => e.path === wtPath)?.outcome).toBe("kept");
                expect(NodeFS.existsSync(wtPath)).toBe(true);
              }),
            () => Effect.sync(() => NodeFS.chmodSync(skillsDir, 0o755)),
          );

          // 4. .agents/skills becomes unreadable after measureWorktree -> Window 2 gate keeps with R-89 reason.
          yield* Effect.ensuring(
            Effect.gen(function* () {
              lockSkillsDirAfterMeasure = true;
              const report = yield* cleanup.runNow;
              lockSkillsDirAfterMeasure = false;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "Skills safety state could not be verified",
              });
              expect(NodeFS.existsSync(wtPath)).toBe(true);
            }),
            Effect.sync(() => {
              lockSkillsDirAfterMeasure = false;
              if (NodeFS.existsSync(skillsDir)) NodeFS.chmodSync(skillsDir, 0o755);
            }),
          );
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapJournal: (base) => ({
                ...base,
                findActiveClaimForRoots: (input) =>
                  failClaimRead
                    ? Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: new Error("simulated-db-error"),
                          }),
                        }),
                      )
                    : base.findActiveClaimForRoots(input),
              }),
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failWorkerLeftovers && job.op === "listLeftovers"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
              wrapFs: (baseFs) => ({
                ...baseFs,
                readDirectory: (directory, options) =>
                  baseFs.readDirectory(directory, options).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (lockSkillsDirAfterMeasure && directory === skillsDir) {
                          lockSkillsDirAfterMeasure = false;
                          NodeFS.chmodSync(skillsDir, 0o000);
                        }
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );

        // 5. Unsupported host (win32/x64): active claim still keeps, clean checkout removes without calling worker.
        const fxWin = yield* createSkillsMaintenanceFixture();
        const winThread = ThreadId.make("thread-maint-win");
        const { wtPath: wtWin } = yield* fxWin.addWorktree("win", winThread);
        let winLeftoverCalls = 0;

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const journal = yield* SkillJournal.SkillOperationJournal;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const wtStat = NodeFS.lstatSync(wtWin, { bigint: true });
          const rootKeys = buildMaintenanceRootKeys({
            projectId: SKILLS_PROJECT_ID,
            canonicalCheckoutPath: NodeFS.realpathSync(wtWin),
            boundaryIdentity: { dev: wtStat.dev, ino: wtStat.ino },
          });
          const op = yield* journal.reserve(
            {
              issuerSessionId: SKILLS_SESSION.sessionId,
              requestId: SkillOperationRequestId.make("req-maint-win-claim"),
              targetIdentity: SkillOperationTargetIdentity.make("skill:v1:maint-win-claim"),
              kind: "setup",
              preconditionDigest: "b".repeat(64),
              plan: { fixture: "win-claim" },
              steps: [{ preimage: "before", postimage: "after", undo: null }],
            },
            {
              projectId: SKILLS_PROJECT_ID,
              claims: [
                {
                  logicalRootKey: rootKeys.logicalRootKeys[0]!,
                  physicalRootKey: rootKeys.physicalRootKeys[0]!,
                  leafKey: null,
                },
              ],
              checkLive: Effect.succeed(true),
            },
          );
          expect(op.kind).toBe("reserved");

          const keptReport = yield* cleanup.runNow;
          expect(keptReport.entries.find((e) => e.path === wtWin)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation is active in this checkout",
          });
          expect(winLeftoverCalls).toBe(0);

          yield* journal.finish(op.operation.opId, "conflict");
          const removedReport = yield* cleanup.runNow;
          expect(removedReport.entries.find((e) => e.path === wtWin)).toMatchObject({
            outcome: "removed",
          });
          expect(winLeftoverCalls).toBe(0);
          expect(NodeFS.existsSync(wtWin)).toBe(false);
        }).pipe(
          Effect.provide(
            fxWin.buildRuntimeLayer({
              platform: "win32",
              architecture: "x64",
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) => {
                  if (job.op === "listLeftovers") winLeftoverCalls += 1;
                  return base.dispatch(job);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "gates Window 1 (taskFolders.remove and inspectCheckout) for nested slots, busy permit, unreadable dirs, non-Git projectPath, permit release on throw, and clean removal",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        fx.setPolicy("tracked-changes");

        const trackedRepository = Effect.fnUntraced(function* (name: string) {
          const folder = fx.path.join(fx.repo, "dist", name);
          yield* fx.fs.makeDirectory(folder, { recursive: true });
          yield* fx.runGit(folder, ["init", "-b", "main"]);
          yield* fx.runGit(folder, ["config", "user.email", "cleanup@example.test"]);
          yield* fx.runGit(folder, ["config", "user.name", "Cleanup test"]);
          yield* fx.fs.writeFileString(fx.path.join(folder, "tracked.txt"), `${name}\n`);
          yield* fx.runGit(folder, ["add", "."]);
          yield* fx.runGit(folder, ["commit", "-m", "initial"]);
          return { name, path: folder };
        });

        const api = yield* trackedRepository("api");
        const web = yield* trackedRepository("web");

        const tfContext = yield* Layer.build(
          layerTaskFoldersWithGit({
            workspaceRoot: fx.repo,
            trackedFolders: [api, web],
            thread: null,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(fx.repo, fx.path.join(fx.root, "t3")),
                NodeCrypto.layer,
              ).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          ),
        );
        const realTaskFolders = Context.get(tfContext, TaskFolders.TaskFolders);
        const plan = yield* realTaskFolders.plan({ projectId: SKILLS_PROJECT_ID });
        const { taskFolder } = yield* realTaskFolders.create({
          plan: plan!,
          branch: "task-maint",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
        });
        const tfRoot = taskFolder.root;
        const apiWorktree = fx.path.join(tfRoot, "dist", "api");
        const webWorktree = fx.path.join(tfRoot, "dist", "web");

        const opHex = "abcdef0123456789abcdef0123456789";
        const apiSlot = fx.path.join(apiWorktree, `.t3-skill-quarantine-${opHex}`);
        NodeFS.mkdirSync(apiSlot, { recursive: true });
        NodeFS.writeFileSync(fx.path.join(apiSlot, "SKILL.md"), "# keep api\n");

        const tfThread = shell({
          id: ThreadId.make("thread-maint-tf"),
          projectId: SKILLS_PROJECT_ID,
          title: "Task Folder Thread",
          branch: "task-maint",
          worktreePath: tfRoot,
          settledAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
        });
        fx.setThreads([tfThread]);

        let removeCalls = 0;
        let throwOnRemove = false;
        fx.setTaskFolders({
          find: (target) => realTaskFolders.find(target),
          remove: (input) =>
            Effect.gen(function* () {
              removeCalls += 1;
              if (throwOnRemove) {
                return yield* new TaskFolderError({
                  operation: "remove",
                  detail: "simulated task folder remove failure",
                });
              }
              return yield* realTaskFolders.remove(input);
            }),
        });

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const executor = yield* SkillExecutor.SkillOperationExecutor;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          // 1. Busy permit: taskFolders.remove is NOT called at all.
          const holdEntered = yield* Deferred.make<void>();
          const releaseHold = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            executor.withMaintenancePermit(
              Effect.gen(function* () {
                yield* Deferred.succeed(holdEntered, undefined);
                yield* Deferred.await(releaseHold);
              }),
            ),
          );
          yield* Deferred.await(holdEntered);
          removeCalls = 0;
          const busyReport = yield* cleanup.runNow;
          expect(removeCalls).toBe(0);
          expect(busyReport.entries.find((e) => e.path === tfRoot)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation is in progress",
          });
          yield* Deferred.succeed(releaseHold, undefined);
          yield* Fiber.join(holder);

          // 2. Throwing taskFolders.remove releases the maintenance permit unconditionally.
          throwOnRemove = true;
          const failReport = yield* cleanup.runNow;
          throwOnRemove = false;
          expect(failReport.entries.find((e) => e.path === tfRoot)?.outcome).toBe("failed");
          expect(yield* executor.withMaintenancePermit(Effect.succeed("released"))).toEqual({
            kind: "acquired",
            value: "released",
          });

          // 3. Leftover slot in nested `api`: `api` kept with Skills reason, `web` removed cleanly, root kept.
          const nestedReport = yield* cleanup.runNow;
          expect(nestedReport.entries.find((e) => e.path === apiWorktree)).toMatchObject({
            outcome: "kept",
            reason: "Leftover Skills operation files remain in this checkout",
          });
          expect(nestedReport.entries.find((e) => e.path === webWorktree)).toMatchObject({
            outcome: "removed",
          });
          expect(nestedReport.entries.find((e) => e.path === tfRoot)).toMatchObject({
            outcome: "kept",
            reason: "Holds a repository that was kept",
          });
          expect(NodeFS.existsSync(apiSlot)).toBe(true);
          expect(NodeFS.existsSync(webWorktree)).toBe(false);

          // 4. Clear `api`'s leftover slot, then make `api/.agents/skills` unreadable -> inspectCheckout fails closed.
          NodeFS.rmSync(apiSlot, { recursive: true, force: true });
          const apiSkillsDir = fx.path.join(apiWorktree, ".agents", "skills");
          NodeFS.mkdirSync(apiSkillsDir, { recursive: true });
          yield* Effect.acquireUseRelease(
            Effect.sync(() => NodeFS.chmodSync(apiSkillsDir, 0o000)),
            () =>
              Effect.gen(function* () {
                const unreadableReport = yield* cleanup.runNow;
                expect(unreadableReport.entries.find((e) => e.path === apiWorktree)).toMatchObject({
                  outcome: "kept",
                  reason: "Skills safety state could not be verified",
                });
                expect(NodeFS.existsSync(apiWorktree)).toBe(true);
              }),
            () => Effect.sync(() => NodeFS.chmodSync(apiSkillsDir, 0o755)),
          );

          // 5. Clean task folder with no Skills state -> removed cleanly.
          const cleanReport = yield* cleanup.runNow;
          expect(cleanReport.entries.find((e) => e.path === apiWorktree)).toMatchObject({
            outcome: "removed",
          });
          expect(cleanReport.entries.find((e) => e.path === tfRoot)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(tfRoot)).toBe(false);

          // 6. Non-Git projectPath (projectIsWorktree: false) with a leftover slot -> kept before taskFolders.remove runs.
          const plainFolder = fx.path.join(fx.worktreesDir, "plain-task-folder");
          const plainSlot = fx.path.join(plainFolder, `.t3-skill-stage-${opHex}`);
          NodeFS.mkdirSync(plainSlot, { recursive: true });
          fx.setThreads([
            shell({
              id: ThreadId.make("thread-maint-tf-plain"),
              projectId: SKILLS_PROJECT_ID,
              title: "Plain Task Folder",
              branch: "plain-task",
              worktreePath: plainFolder,
              settledAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
            }),
          ]);
          let plainRemoveCalls = 0;
          fx.setTaskFolders({
            find: () =>
              Effect.succeed({
                root: plainFolder,
                projectId: SKILLS_PROJECT_ID,
                projectRoot: fx.repo,
                anchor: fx.repo,
                projectPath: plainFolder,
                projectIsWorktree: false,
                repositories: [],
              }),
            remove: () =>
              Effect.sync(() => {
                plainRemoveCalls += 1;
                return { removed: [plainFolder], kept: [] };
              }),
          });
          const plainReport = yield* cleanup.runNow;
          expect(plainRemoveCalls).toBe(0);
          expect(plainReport.entries.find((e) => e.path === plainFolder)).toMatchObject({
            outcome: "kept",
            reason: "Leftover Skills operation files remain in this checkout",
          });
          expect(NodeFS.existsSync(plainSlot)).toBe(true);
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "removes a checkout with no Skills state identically to base with 1 permit attempt, 1 indexed claim read, and 1 scoped listLeftovers observation",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        const threadId = ThreadId.make("thread-maint-clean");
        const { wtPath } = yield* fx.addWorktree("clean-no-skills", threadId);

        let permitAttempts = 0;
        let claimLookups = 0;
        let listLeftoversCalls = 0;
        const gitOps: Array<{ readonly operation: string; readonly args: ReadonlyArray<string> }> =
          [];

        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const report = yield* cleanup.runNow;
          expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
          expect(report.entries).toHaveLength(1);
          expect(report.entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "removed",
            path: wtPath,
            projectPath: fx.repo,
            threadId,
          });
          expect(report.entries[0]?.reason).toMatch(/^Settled for \d+ days$/u);
          expect(report.entries[0]?.bytes).toBeGreaterThan(0);
          expect(NodeFS.existsSync(wtPath)).toBe(false);

          expect(permitAttempts).toBe(1);
          expect(claimLookups).toBe(1);
          expect(listLeftoversCalls).toBe(1);
          // Zero Skills-triggered Git commands: every Git command belongs solely to StorageCleanup.
          expect(gitOps.every((entry) => entry.operation.startsWith("StorageCleanup."))).toBe(true);
          expect(
            gitOps.some(
              (entry) => entry.args.includes("worktree") && entry.args.includes("remove"),
            ),
          ).toBe(true);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapExecutor: (base) => ({
                ...base,
                withMaintenancePermit: (effect) => {
                  permitAttempts += 1;
                  return base.withMaintenancePermit(effect);
                },
              }),
              wrapJournal: (base) => ({
                ...base,
                findActiveClaimForRoots: (input) => {
                  claimLookups += 1;
                  return base.findActiveClaimForRoots(input);
                },
              }),
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) => {
                  if (job.op === "listLeftovers") listLeftoversCalls += 1;
                  return base.dispatch(job);
                },
              }),
              wrapGit: (base) => ({
                ...base,
                execute: (input) => {
                  gitOps.push({ operation: input.operation, args: input.args });
                  return base.execute(input);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "keeps a repair-required checkout across a server restart without applying repair, and removes it only after deleted-thread R-90 acknowledge and manual slot clearance",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        const threadId = ThreadId.make("thread-maint-restart");
        const { wtPath, threadShell } = yield* fx.addWorktree("restart", threadId, {
          createAgentsDir: true,
        });

        let failDiscard = false;
        let origRemoveOpId!: SkillOperationId;
        let quarantineDir!: string;

        // Runtime 1: create repair-required operation with intact quarantine, verify Pass 1 keeps it.
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const pkgRef = yield* fx.importSkillPackage({
            packageId: "pkg-restart-demo",
            componentId: "restart-demo",
            skillMd: "---\nname: restart-demo\ndescription: restart\n---\n# restart\n",
          });
          const installed = yield* fx.installSkillCopy({
            threadId,
            leaf: "restart-demo",
            ref: pkgRef,
            requestId: "req-maint-restart-install",
          });

          const remPrev = yield* placements.previewCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            placementId: installed.placementId,
          });
          expect(remPrev.status).toBe("ready");
          if (remPrev.status !== "ready") return;

          failDiscard = true;
          const remRes = yield* placements.applyCopyRemove({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-restart-remove"),
          });
          failDiscard = false;
          expect(remRes.operation.status).toBe("repair-required");
          origRemoveOpId = remRes.operation.opId;
          quarantineDir = fx.path.join(wtPath, `.t3-skill-quarantine-${origRemoveOpId}`);
          expect(NodeFS.existsSync(quarantineDir)).toBe(true);

          const pass1 = yield* cleanup.runNow;
          expect(pass1.counts.removed).toBe(0);
          expect(pass1.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(NodeFS.existsSync(quarantineDir)).toBe(true);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failDiscard && job.op === "discard"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
            }),
          ),
        );

        // Runtime 2 (brand new server instance on the same SQLite DB & checkout):
        // Startup must NOT apply/finish/retire the repair; Pass 2 still keeps; deleted thread still
        // keeps; explicit R-90 present-unregistered acknowledge retires claim but leaves slot ->
        // Pass 2c keeps for leftover slot -> manual slot removal -> Pass 3 removes worktree!
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const journal = yield* SkillJournal.SkillOperationJournal;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          const sql = yield* SqlClient.SqlClient;

          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");
          const persistedAfterStart = yield* journal.findById(origRemoveOpId, {
            includePaths: false,
          });
          expect(persistedAfterStart?.status).toBe("repair-required");

          // Pass 2: live thread after restart -> still kept for repair-required.
          const pass2 = yield* cleanup.runNow;
          expect(pass2.counts.removed).toBe(0);
          expect(pass2.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(NodeFS.existsSync(quarantineDir)).toBe(true);

          // Soft-delete the thread while the checkout remains on disk.
          const deletedShell: OrchestrationV2ThreadShell = {
            ...threadShell,
            deletedAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
          };
          fx.setThreads([deletedShell]);
          yield* sql`
            INSERT OR REPLACE INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              ${threadId}, ${SKILLS_PROJECT_ID}, ${deletedShell.title}, 'codex', 'full-access', 'default',
              ${SKILLS_AT}, ${SKILLS_AT}, NULL, ${SKILLS_AT}, ${JSON.stringify(deletedShell)}
            )
          `;

          // Pass 2b: deleted thread with worktreeOnDelete -> still kept while repair-required claim holds.
          const pass2b = yield* cleanup.runNow;
          expect(pass2b.counts.removed).toBe(0);
          expect(pass2b.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });

          // R-96a: while quarantineDir remains, present-unregistered acknowledge refuses naming it.
          const blockedAckPreview = yield* placements.previewCopyRepair({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            opId: origRemoveOpId,
            disposition: "acknowledge",
          });
          expect(blockedAckPreview.status).toBe("refused");
          if (blockedAckPreview.status === "refused") {
            expect(blockedAckPreview.reason).toBe("repair-manual-clear");
            expect(blockedAckPreview.guidance).toContain(quarantineDir);
          }

          // After the person manually clears quarantineDir, explicit checkout-unregistered acknowledge retires the parent and releases claims.
          NodeFS.rmSync(quarantineDir, { recursive: true, force: true });
          const ackPreview = yield* placements.previewCopyRepair({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            opId: origRemoveOpId,
            disposition: "acknowledge",
          });
          expect(ackPreview.status).toBe("ready");
          if (ackPreview.status !== "ready") return;
          expect(ackPreview.finishDisposition).toBe("checkout-unregistered");
          const ackApplied = yield* placements.applyCopyRepair({
            session: SKILLS_SESSION,
            environmentId: SKILLS_ENV_ID,
            reviewId: ackPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-maint-restart-ack"),
          });
          expect(ackApplied.operation.status).toBe("applied");
          expect((yield* journal.findById(origRemoveOpId, { includePaths: false }))?.status).toBe(
            "retired",
          );

          // Pass 3 removes the worktree once the slot is cleared and the repair is acknowledged.
          const pass3 = yield* cleanup.runNow;
          expect(pass3.counts.removed).toBe(1);
          expect(pass3.entries.find((e) => e.path === wtPath)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(wtPath)).toBe(false);
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "keeps an outer worktree and custom-layout task folder when a nested deleted-registration project holds a repair-required Copy claim, and removes after acknowledge and manual slot clearance (R-94a)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        // Part A: Single worktree containing a nested registered project whose registration is deleted.
        const fx = yield* createSkillsMaintenanceFixture();
        fx.setPolicy("tracked-changes");
        const { wtPath: outer, threadShell: outerThread } = yield* fx.addWorktree(
          "r94a-outer",
          ThreadId.make("thread-r94a-outer"),
        );
        fx.setThreads([outerThread]);
        const nestedId = ProjectId.make("project-r94a-nested");
        const nested = fx.path.join(outer, "registered-child");
        yield* fx.fs.makeDirectory(fx.path.join(nested, ".agents", "skills"), { recursive: true });
        const projectTemplate = fx.projects.get(SKILLS_PROJECT_ID)!;
        fx.projects.set(nestedId, {
          ...projectTemplate,
          projectId: nestedId,
          workspaceRoot: nested,
        });

        let failDiscard = false;
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          const journal = yield* SkillJournal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            ) VALUES (
              ${nestedId}, 'Nested Child Project', ${nested}, '[]', ${SKILLS_AT}, ${SKILLS_AT}
            )
          `;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r94a-nested",
            componentId: "r94a-nested",
            skillMd: "---\nname: r94a-nested\ndescription: nested\n---\n# R-94a retained bytes\n",
          });
          const authority = { session: SKILLS_SESSION, environmentId: SKILLS_ENV_ID };
          const preview = yield* placements.previewCopyInstall({
            ...authority,
            destination: { kind: "registered", projectId: nestedId },
            leaf: "r94a-nested",
            ref,
          });
          expect(preview).toMatchObject({ status: "ready" });
          if (preview.status !== "ready") return;
          const installed = yield* placements.applyCopyInstall({
            ...authority,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-install"),
          });
          expect(installed.operation.status).toBe("applied");

          const store = yield* SkillPlacementStore;
          const placement = Option.getOrThrow(
            yield* store.findPlacementByLastOperationId(installed.operation.opId),
          );
          const remPrev = yield* placements.previewCopyRemove({
            ...authority,
            placementId: placement.placement.placementId,
          });
          expect(remPrev).toMatchObject({ status: "ready" });
          if (remPrev.status !== "ready") return;

          failDiscard = true;
          const failed = yield* placements.applyCopyRemove({
            ...authority,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-remove"),
          });
          failDiscard = false;
          expect(failed.operation.status).toBe("repair-required");

          const nestedSlot = fx.path.join(nested, `.t3-skill-quarantine-${failed.operation.opId}`);
          expect(NodeFS.readFileSync(fx.path.join(nestedSlot, "SKILL.md"), "utf8")).toContain(
            "# R-94a retained bytes",
          );

          // While nested project is registered, live containment check keeps outer.
          const whileRegistered = yield* cleanup.runNow;
          expect(whileRegistered.entries.find((e) => e.path === outer)).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });

          // Soft-delete the nested project registration: live containment check no longer fires,
          // so the Skills gate MUST keep outer for the nested repair-required Copy claim!
          fx.projects.set(nestedId, {
            ...projectTemplate,
            projectId: nestedId,
            workspaceRoot: nested,
            deletedAt: SKILLS_AT,
          });
          yield* sql`UPDATE projection_projects SET deleted_at = ${SKILLS_AT} WHERE project_id = ${nestedId}`;

          const afterDelete = yield* cleanup.runNow;
          expect(afterDelete.counts.removed).toBe(0);
          expect(afterDelete.entries.find((e) => e.path === outer)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(NodeFS.readFileSync(fx.path.join(nestedSlot, "SKILL.md"), "utf8")).toContain(
            "# R-94a retained bytes",
          );

          // R-96a: refuse while nestedSlot remains; clear nestedSlot first, then acknowledge -> next pass removes outer cleanly.
          const blockedAck = yield* placements.previewCopyRepair({
            ...authority,
            opId: failed.operation.opId,
            disposition: "acknowledge",
          });
          expect(blockedAck.status).toBe("refused");
          if (blockedAck.status === "refused") {
            expect(blockedAck.reason).toBe("repair-manual-clear");
            expect(blockedAck.guidance).toContain(nestedSlot);
          }

          NodeFS.rmSync(nestedSlot, { recursive: true, force: true });
          const ackPrev = yield* placements.previewCopyRepair({
            ...authority,
            opId: failed.operation.opId,
            disposition: "acknowledge",
          });
          expect(ackPrev.status).toBe("ready");
          if (ackPrev.status !== "ready") return;
          expect(ackPrev.finishDisposition).toBe("checkout-unregistered");
          const ackApplied = yield* placements.applyCopyRepair({
            ...authority,
            reviewId: ackPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-ack"),
          });
          expect(ackApplied.operation.status).toBe("applied");
          expect(
            (yield* journal.findById(failed.operation.opId, { includePaths: false }))?.status,
          ).toBe("retired");

          const afterAckAndClear = yield* cleanup.runNow;
          expect(afterAckAndClear.counts.removed).toBe(1);
          expect(afterAckAndClear.entries.find((e) => e.path === outer)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(outer)).toBe(false);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failDiscard && job.op === "discard"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
            }),
          ),
        );

        // Part B: Non-Git / custom-layout task folder with a nested deleted-registration repair claim.
        const fxLayout = yield* createSkillsMaintenanceFixture();
        fxLayout.setPolicy("tracked-changes");
        const plainWorkspace = fxLayout.path.join(fxLayout.root, "custom-layout-project");
        const trackedSub = fxLayout.path.join(plainWorkspace, "sub");
        yield* fxLayout.fs.makeDirectory(trackedSub, { recursive: true });
        yield* fxLayout.runGit(trackedSub, ["init", "-b", "main"]);
        yield* fxLayout.runGit(trackedSub, ["config", "user.email", "cleanup@example.test"]);
        yield* fxLayout.runGit(trackedSub, ["config", "user.name", "Cleanup test"]);
        yield* fxLayout.fs.writeFileString(fxLayout.path.join(trackedSub, "tracked.txt"), "sub\n");
        yield* fxLayout.runGit(trackedSub, ["add", "."]);
        yield* fxLayout.runGit(trackedSub, ["commit", "-m", "initial"]);
        const teardownMarker = fxLayout.path.join(plainWorkspace, "layout-teardown-ran");
        yield* fxLayout.fs.writeFileString(
          fxLayout.path.join(plainWorkspace, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create:
                'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/sub" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/sub" main',
              remove: 'touch "$T3_PROJECT_ROOT/layout-teardown-ran"',
            },
          }),
        );
        const tfCtx = yield* Layer.build(
          layerTaskFoldersWithGit({
            workspaceRoot: plainWorkspace,
            trackedFolders: [{ name: "sub", path: trackedSub }],
            thread: null,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(fxLayout.repo, fxLayout.path.join(fxLayout.root, "t3")),
                NodeCrypto.layer,
              ).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          ),
        );
        const tfSvc = Context.get(tfCtx, TaskFolders.TaskFolders);
        const tfPlan = yield* tfSvc.plan({ projectId: SKILLS_PROJECT_ID });
        const { taskFolder } = yield* tfSvc.create({
          plan: tfPlan!,
          branch: "r94a-custom-layout",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
        });
        expect(taskFolder.projectIsWorktree).toBe(false);
        const tfProjectPath = taskFolder.projectPath;
        const tfNested = fxLayout.path.join(tfProjectPath, "nested-child");
        yield* fxLayout.fs.makeDirectory(fxLayout.path.join(tfNested, ".agents", "skills"), {
          recursive: true,
        });
        const tfNestedId = ProjectId.make("project-r94a-tf-nested");
        const layoutProjectTemplate = fxLayout.projects.get(SKILLS_PROJECT_ID)!;
        fxLayout.projects.set(tfNestedId, {
          ...layoutProjectTemplate,
          projectId: tfNestedId,
          workspaceRoot: tfNested,
        });
        fxLayout.setThreads([
          shell({
            id: ThreadId.make("thread-r94a-custom-layout"),
            projectId: SKILLS_PROJECT_ID,
            branch: "r94a-custom-layout",
            worktreePath: tfProjectPath,
            settledAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
          }),
        ]);
        fxLayout.setTaskFolders({ find: tfSvc.find, remove: tfSvc.remove });

        let failLayoutDiscard = false;
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            ) VALUES (
              ${tfNestedId}, 'Nested Layout Project', ${tfNested}, '[]', ${SKILLS_AT}, ${SKILLS_AT}
            )
          `;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const ref = yield* fxLayout.importSkillPackage({
            packageId: "pkg-r94a-layout",
            componentId: "r94a-layout",
            skillMd: "---\nname: r94a-layout\ndescription: layout\n---\n# Layout bytes\n",
          });
          const authority = { session: SKILLS_SESSION, environmentId: SKILLS_ENV_ID };
          const preview = yield* placements.previewCopyInstall({
            ...authority,
            destination: { kind: "registered", projectId: tfNestedId },
            leaf: "r94a-layout",
            ref,
          });
          expect(preview).toMatchObject({ status: "ready" });
          if (preview.status !== "ready") return;
          const installed = yield* placements.applyCopyInstall({
            ...authority,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-layout-install"),
          });
          const store = yield* SkillPlacementStore;
          const placement = Option.getOrThrow(
            yield* store.findPlacementByLastOperationId(installed.operation.opId),
          );
          const remPrev = yield* placements.previewCopyRemove({
            ...authority,
            placementId: placement.placement.placementId,
          });
          expect(remPrev).toMatchObject({ status: "ready" });
          if (remPrev.status !== "ready") return;
          failLayoutDiscard = true;
          const failed = yield* placements.applyCopyRemove({
            ...authority,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-layout-remove"),
          });
          failLayoutDiscard = false;
          expect(failed.operation.status).toBe("repair-required");

          // Delete nested project registration -> custom-layout task folder keeps before layout.remove runs.
          fxLayout.projects.set(tfNestedId, {
            ...layoutProjectTemplate,
            projectId: tfNestedId,
            workspaceRoot: tfNested,
            deletedAt: SKILLS_AT,
          });
          yield* sql`UPDATE projection_projects SET deleted_at = ${SKILLS_AT} WHERE project_id = ${tfNestedId}`;

          const keptLayout = yield* cleanup.runNow;
          expect(keptLayout.counts.removed).toBe(0);
          expect(keptLayout.entries.find((e) => e.path === tfProjectPath)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(NodeFS.existsSync(teardownMarker)).toBe(false);

          // R-96a: refuse while quarantine remains inside tfNested; clear it first, then acknowledge -> next pass runs layout.remove.
          const tfNestedSlot = fxLayout.path.join(
            tfNested,
            `.t3-skill-quarantine-${failed.operation.opId}`,
          );
          const blockedLayoutAck = yield* placements.previewCopyRepair({
            ...authority,
            opId: failed.operation.opId,
            disposition: "acknowledge",
          });
          expect(blockedLayoutAck.status).toBe("refused");
          if (blockedLayoutAck.status === "refused") {
            expect(blockedLayoutAck.reason).toBe("repair-manual-clear");
            expect(blockedLayoutAck.guidance).toContain(tfNestedSlot);
          }

          NodeFS.rmSync(tfNestedSlot, { recursive: true, force: true });
          const ackPrev = yield* placements.previewCopyRepair({
            ...authority,
            opId: failed.operation.opId,
            disposition: "acknowledge",
          });
          expect(ackPrev.status).toBe("ready");
          if (ackPrev.status !== "ready") return;
          yield* placements.applyCopyRepair({
            ...authority,
            reviewId: ackPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r94a-layout-ack"),
          });
          NodeFS.rmSync(tfNested, { recursive: true, force: true });

          const removedLayout = yield* cleanup.runNow;
          expect(removedLayout.counts.removed).toBeGreaterThanOrEqual(1);
          expect(NodeFS.existsSync(teardownMarker)).toBe(true);
          expect(NodeFS.existsSync(tfProjectPath)).toBe(false);
        }).pipe(
          Effect.provide(
            fxLayout.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failLayoutDiscard && job.op === "discard"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "observes leftover quarantine, stage, and swap slots via no-follow listings on unsupported hosts, with and without claims, and removes clean checkouts (R-94b)",
    () =>
      Effect.gen(function* () {
        const opHex = "0123456789abcdef0123456789abcdef";
        const slotCases = [
          {
            kind: "quarantine",
            relPath: `.t3-skill-quarantine-${opHex}`,
          },
          {
            kind: "stage",
            relPath: `.t3-skill-stage-${opHex}`,
          },
          {
            kind: "swap",
            relPath: `.agents/skills/.t3-skill-swap-${opHex}`,
          },
        ] as const;

        // 1. Without claims: each slot kind keeps on an unsupported host; clearing removes cleanly.
        for (const slotCase of slotCases) {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const threadId = ThreadId.make(`thread-r94b-noclaim-${slotCase.kind}`);
          const { wtPath } = yield* fx.addWorktree(`r94b-noclaim-${slotCase.kind}`, threadId);
          const slotDir = fx.path.join(wtPath, slotCase.relPath);
          yield* fx.fs.makeDirectory(slotDir, { recursive: true });
          yield* fx.fs.writeFileString(
            fx.path.join(slotDir, "SKILL.md"),
            `# R-94b ${slotCase.kind} bytes\n`,
          );

          let workerCalls = 0;
          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const kept = yield* cleanup.runNow;
            expect(kept.counts.removed).toBe(0);
            expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Leftover Skills operation files remain in this checkout",
            });
            expect(NodeFS.readFileSync(fx.path.join(slotDir, "SKILL.md"), "utf8")).toContain(
              `# R-94b ${slotCase.kind} bytes`,
            );
            expect(workerCalls).toBe(0);

            // Clearing the slot permits removal on the same unsupported host without calling worker.
            NodeFS.rmSync(slotDir, { recursive: true, force: true });
            const removed = yield* cleanup.runNow;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
            expect(workerCalls).toBe(0);
          }).pipe(
            Effect.provide(
              fx.buildRuntimeLayer({
                architecture: "ia32",
                wrapWorker: (base) => ({
                  ...base,
                  dispatch: (job) => {
                    if (job.op === "listLeftovers") workerCalls += 1;
                    return base.dispatch(job);
                  },
                }),
              }),
            ),
          );
        }

        // 2. With active Copy repair-required claim: each slot kind keeps for the claim on win32/x64.
        for (const slotCase of slotCases) {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const threadId = ThreadId.make(`thread-r94b-claim-${slotCase.kind}`);
          const { wtPath } = yield* fx.addWorktree(`r94b-claim-${slotCase.kind}`, threadId);
          const slotDir = fx.path.join(wtPath, slotCase.relPath);
          yield* fx.fs.makeDirectory(slotDir, { recursive: true });
          yield* fx.fs.writeFileString(
            fx.path.join(slotDir, "SKILL.md"),
            `# R-94b claimed ${slotCase.kind}\n`,
          );

          let workerCalls = 0;
          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const journal = yield* SkillJournal.SkillOperationJournal;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const wtStat = NodeFS.lstatSync(wtPath, { bigint: true });
            const canonicalWt = NodeFS.realpathSync(wtPath);
            const rootKeys = buildMaintenanceRootKeys({
              projectId: SKILLS_PROJECT_ID,
              canonicalCheckoutPath: canonicalWt,
              boundaryIdentity: { dev: wtStat.dev, ino: wtStat.ino },
            });
            const reserved = yield* journal.reserve(
              {
                issuerSessionId: SKILLS_SESSION.sessionId,
                requestId: SkillOperationRequestId.make(`req-r94b-${slotCase.kind}`),
                targetIdentity: SkillOperationTargetIdentity.make(`skill:v1:r94b-${slotCase.kind}`),
                kind: "remove-copy",
                preconditionDigest: "c".repeat(64),
                plan: {
                  executorVersion: 1,
                  plan: { copyVersion: 1, witness: { boundaryPath: canonicalWt } },
                },
                steps: [{ preimage: "before", postimage: "after", undo: null }],
              },
              {
                projectId: SKILLS_PROJECT_ID,
                claims: [
                  {
                    logicalRootKey: rootKeys.logicalRootKeys[0]!,
                    physicalRootKey: rootKeys.physicalRootKeys[0]!,
                    leafKey: "leaf-a",
                  },
                ],
                checkLive: Effect.succeed(true),
              },
            );
            yield* journal.finish(reserved.operation.opId, "repair-required");

            const keptByClaim = yield* cleanup.runNow;
            expect(keptByClaim.counts.removed).toBe(0);
            expect(keptByClaim.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "A Skills operation requires repair in this checkout",
            });
            expect(workerCalls).toBe(0);

            // Retiring the claim still leaves the slot, which keeps on the unsupported host.
            yield* journal.retireRepair(reserved.operation.opId);
            const keptBySlot = yield* cleanup.runNow;
            expect(keptBySlot.counts.removed).toBe(0);
            expect(keptBySlot.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Leftover Skills operation files remain in this checkout",
            });
            expect(workerCalls).toBe(0);
          }).pipe(
            Effect.provide(
              fx.buildRuntimeLayer({
                platform: "win32",
                architecture: "x64",
                wrapWorker: (base) => ({
                  ...base,
                  dispatch: (job) => {
                    if (job.op === "listLeftovers") workerCalls += 1;
                    return base.dispatch(job);
                  },
                }),
              }),
            ),
          );
        }

        // 3. Listing failure (unreadable .agents/skills) on unsupported host fails closed as unobservable,
        //    and a separate clean checkout on the same unsupported host is removed.
        const fxUnreadable = yield* createSkillsMaintenanceFixture();
        fxUnreadable.setPolicy("tracked-changes");
        const { wtPath: wtUnreadable } = yield* fxUnreadable.addWorktree(
          "r94b-unreadable",
          ThreadId.make("thread-r94b-unreadable"),
        );
        const skillsDir = fxUnreadable.path.join(wtUnreadable, ".agents", "skills");
        yield* fxUnreadable.fs.makeDirectory(skillsDir, { recursive: true });
        let locked = false;
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const kept = yield* cleanup.runNow;
          expect(kept.counts.removed).toBe(0);
          expect(kept.entries.find((e) => e.path === wtUnreadable)).toMatchObject({
            outcome: "kept",
            reason: "Skills safety state could not be verified",
          });
          expect(locked).toBe(true);
        }).pipe(
          Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(skillsDir, 0o755))),
          Effect.provide(
            fxUnreadable.buildRuntimeLayer({
              architecture: "ia32",
              wrapJournal: (base) => ({
                ...base,
                findActiveClaimForRoots: (input) =>
                  base.findActiveClaimForRoots(input).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (!locked) {
                          locked = true;
                          NodeFS.chmodSync(skillsDir, 0o000);
                        }
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );

        const fxClean = yield* createSkillsMaintenanceFixture();
        fxClean.setPolicy("tracked-changes");
        const { wtPath: wtClean } = yield* fxClean.addWorktree(
          "r94b-clean",
          ThreadId.make("thread-r94b-clean"),
        );
        let cleanWorkerCalls = 0;
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const removed = yield* cleanup.runNow;
          expect(removed.counts.removed).toBe(1);
          expect(removed.entries.find((e) => e.path === wtClean)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(wtClean)).toBe(false);
          expect(cleanWorkerCalls).toBe(0);
        }).pipe(
          Effect.provide(
            fxClean.buildRuntimeLayer({
              architecture: "ia32",
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) => {
                  if (job.op === "listLeftovers") cleanWorkerCalls += 1;
                  return base.dispatch(job);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "resolves symlinked Skills parents inside candidate tree once, skips outside targets and regular files, fails closed on unresolvable links, and removes checkouts with Setup's .claude/skills alias (R-94c)",
    () =>
      Effect.gen(function* () {
        const opHex = "0123456789abcdef0123456789abcdef";
        const swapName = `.t3-skill-swap-${opHex}`;

        // 1. Review's exact sequence: .agents -> .agents-real (inside tree) holding a swap slot keeps,
        //    and removing the slot lets the next pass remove the checkout.
        {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            "r94c-agents-in-tree",
            ThreadId.make("thread-r94c-agents-in-tree"),
          );
          const realSlot = fx.path.join(wtPath, ".agents-real", "skills", swapName);
          yield* fx.fs.makeDirectory(realSlot, { recursive: true });
          yield* fx.fs.writeFileString(fx.path.join(realSlot, "SKILL.md"), "# R-94c swap bytes\n");
          NodeFS.symlinkSync(".agents-real", fx.path.join(wtPath, ".agents"));

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const kept = yield* cleanup.runNow;
            expect(kept.counts.removed).toBe(0);
            expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Leftover Skills operation files remain in this checkout",
            });
            expect(NodeFS.readFileSync(fx.path.join(realSlot, "SKILL.md"), "utf8")).toContain(
              "# R-94c swap bytes",
            );

            NodeFS.rmSync(realSlot, { recursive: true, force: true });
            const removed = yield* cleanup.runNow;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }

        // 2. .agents/skills -> ../shared-skills AND .claude/skills -> ../shared-skills (two names
        //    reaching the same in-tree target): observed ONCE, keeps with slot, removes when clean.
        {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            "r94c-skills-in-tree-dedup",
            ThreadId.make("thread-r94c-skills-in-tree-dedup"),
          );
          const sharedSkills = fx.path.join(wtPath, "shared-skills");
          const sharedSlot = fx.path.join(sharedSkills, swapName);
          yield* fx.fs.makeDirectory(sharedSlot, { recursive: true });
          yield* fx.fs.writeFileString(fx.path.join(sharedSlot, "SKILL.md"), "# R-94c shared\n");
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents"), { recursive: true });
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".claude"), { recursive: true });
          NodeFS.symlinkSync("../shared-skills", fx.path.join(wtPath, ".agents", "skills"));
          NodeFS.symlinkSync("../shared-skills", fx.path.join(wtPath, ".claude", "skills"));
          const canonicalShared = NodeFS.realpathSync(sharedSkills);

          let observingSlots = false;
          let sharedReadsDuringObservation = 0;
          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const kept = yield* cleanup.runNow;
            observingSlots = false;
            expect(kept.counts.removed).toBe(0);
            expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Leftover Skills operation files remain in this checkout",
            });
            expect(sharedReadsDuringObservation).toBe(1);

            NodeFS.rmSync(sharedSlot, { recursive: true, force: true });
            sharedReadsDuringObservation = 0;
            const removed = yield* cleanup.runNow;
            observingSlots = false;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(sharedReadsDuringObservation).toBe(1);
            expect(NodeFS.existsSync(wtPath)).toBe(false);
          }).pipe(
            Effect.provide(
              fx.buildRuntimeLayer({
                wrapJournal: (base) => ({
                  ...base,
                  findActiveClaimForRoots: (input) =>
                    base.findActiveClaimForRoots(input).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          observingSlots = true;
                        }),
                      ),
                    ),
                }),
                wrapFs: (baseFs) => ({
                  ...baseFs,
                  readDirectory: (directory, options) => {
                    if (observingSlots && directory === canonicalShared) {
                      sharedReadsDuringObservation += 1;
                    }
                    return baseFs.readDirectory(directory, options);
                  },
                }),
              }),
            ),
          );
        }

        // 3. Targets outside the candidate tree (.agents and .agents/skills): skipped, checkout
        //    removed, outside directories and their files left completely untouched.
        for (const variant of ["agents-outside", "skills-outside"] as const) {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            `r94c-${variant}`,
            ThreadId.make(`thread-r94c-${variant}`),
          );
          const outsideRoot = fx.path.join(fx.root, `outside-${variant}`);
          const outsideSlot =
            variant === "agents-outside"
              ? fx.path.join(outsideRoot, "skills", swapName)
              : fx.path.join(outsideRoot, swapName);
          yield* fx.fs.makeDirectory(outsideSlot, { recursive: true });
          yield* fx.fs.writeFileString(fx.path.join(outsideSlot, "SKILL.md"), "# outside bytes\n");
          if (variant === "agents-outside") {
            NodeFS.symlinkSync(outsideRoot, fx.path.join(wtPath, ".agents"));
          } else {
            yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents"), { recursive: true });
            NodeFS.symlinkSync(outsideRoot, fx.path.join(wtPath, ".agents", "skills"));
          }

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const removed = yield* cleanup.runNow;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
            expect(NodeFS.readFileSync(fx.path.join(outsideSlot, "SKILL.md"), "utf8")).toContain(
              "# outside bytes",
            );
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }

        // 4. Unresolvable symlinks (dangling and loop) fail closed as unobservable.
        for (const brokenKind of ["dangling", "loop"] as const) {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            `r94c-${brokenKind}`,
            ThreadId.make(`thread-r94c-${brokenKind}`),
          );
          if (brokenKind === "dangling") {
            NodeFS.symlinkSync("does-not-exist", fx.path.join(wtPath, ".agents"));
          } else {
            NodeFS.symlinkSync(".agents-b", fx.path.join(wtPath, ".agents"));
            NodeFS.symlinkSync(".agents", fx.path.join(wtPath, ".agents-b"));
          }

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const kept = yield* cleanup.runNow;
            expect(kept.counts.removed).toBe(0);
            expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "kept",
              reason: "Skills safety state could not be verified",
            });
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }

        // 5. Regular files at .agents or .agents/skills stay skip and remove cleanly.
        for (const fileVariant of ["agents-file", "skills-file"] as const) {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            `r94c-${fileVariant}`,
            ThreadId.make(`thread-r94c-${fileVariant}`),
          );
          if (fileVariant === "agents-file") {
            yield* fx.fs.writeFileString(fx.path.join(wtPath, ".agents"), "not a directory\n");
          } else {
            yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents"), { recursive: true });
            yield* fx.fs.writeFileString(
              fx.path.join(wtPath, ".agents", "skills"),
              "not a directory\n",
            );
          }

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const removed = yield* cleanup.runNow;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }

        // 6. Checkout with Setup's own .claude/skills -> ../.agents/skills alias and no slot is
        //    observed once and removed cleanly.
        {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath } = yield* fx.addWorktree(
            "r94c-setup-alias",
            ThreadId.make("thread-r94c-setup-alias"),
          );
          const agentsSkills = fx.path.join(wtPath, ".agents", "skills");
          yield* fx.fs.makeDirectory(agentsSkills, { recursive: true });
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".claude"), { recursive: true });
          NodeFS.symlinkSync("../.agents/skills", fx.path.join(wtPath, ".claude", "skills"));
          const canonicalAgentsSkills = NodeFS.realpathSync(agentsSkills);

          let observingSlots = false;
          let serverReadsDuringObservation = 0;
          let workerListCalls = 0;
          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const removed = yield* cleanup.runNow;
            observingSlots = false;
            expect(removed.counts.removed).toBe(1);
            expect(removed.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
            // On supported hosts, worker listLeftovers already observes .agents/skills once;
            // .claude/skills deduplicates onto it with 0 duplicate server reads.
            const hostPlatform = yield* HostProcess.Platform;
            const hostArch = yield* HostProcess.Architecture;
            if (isSupportedWorkerHost(hostPlatform, hostArch)) {
              expect(workerListCalls).toBe(1);
              expect(serverReadsDuringObservation).toBe(0);
            } else {
              expect(serverReadsDuringObservation).toBe(1);
            }
          }).pipe(
            Effect.provide(
              fx.buildRuntimeLayer({
                wrapJournal: (base) => ({
                  ...base,
                  findActiveClaimForRoots: (input) =>
                    base.findActiveClaimForRoots(input).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          observingSlots = true;
                        }),
                      ),
                    ),
                }),
                wrapWorker: (base) => ({
                  ...base,
                  dispatch: (job) => {
                    if (job.op === "listLeftovers") workerListCalls += 1;
                    return base.dispatch(job);
                  },
                }),
                wrapFs: (baseFs) => ({
                  ...baseFs,
                  readDirectory: (directory, options) => {
                    if (observingSlots && directory === canonicalAgentsSkills) {
                      serverReadsDuringObservation += 1;
                    }
                    return baseFs.readDirectory(directory, options);
                  },
                }),
              }),
            ),
          );
        }
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "does not keep a checkout for a repair-required Setup claim while still keeping pending Setup and Copy claims (R-94d)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;

        // 1. Review's exact real SkillSetup sequence on a non-Git task folder: worker lost after
        //    createSetupParent -> repair-required Setup -> delete project registration -> move
        //    empty .agents aside -> cleanup removes the checkout instead of keeping forever.
        if (isSupportedWorkerHost(hostPlatform, hostArch)) {
          const fx = yield* createSkillsMaintenanceFixture();
          const threadId = ThreadId.make("thread-r94d-setup-task");
          const plain = fx.path.join(fx.root, "r94d-plain-project");
          yield* fx.fs.makeDirectory(plain);
          yield* fx.fs.writeFileString(
            fx.path.join(plain, "t3.json"),
            JSON.stringify({
              worktreeLayout: { create: 'mkdir -p "$T3_WORKTREE_PROJECT_PATH"' },
            }),
          );
          const tfCtx = yield* Layer.build(
            layerTaskFoldersWithGit({
              workspaceRoot: plain,
              trackedFolders: [],
              thread: null,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerConfig.layerTest(fx.repo, fx.path.join(fx.root, "t3")),
                  NodeCrypto.layer,
                ).pipe(Layer.provideMerge(NodeServices.layer)),
              ),
            ),
          );
          const tfSvc = Context.get(tfCtx, TaskFolders.TaskFolders);
          const plan = yield* tfSvc.plan({ projectId: SKILLS_PROJECT_ID });
          const { taskFolder } = yield* tfSvc.create({
            plan: plan!,
            branch: "r94d-setup-task",
            projectStart: { refName: "main", baseRefName: "main" },
            startFromOrigin: false,
          });
          const wtPath = taskFolder.projectPath;
          expect(taskFolder.projectIsWorktree).toBe(false);
          fx.setThreads([
            shell({
              id: threadId,
              projectId: SKILLS_PROJECT_ID,
              branch: "r94d-setup-task",
              worktreePath: wtPath,
              settledAt: DateTime.makeUnsafe(Date.parse(SKILLS_AT)),
            }),
          ]);
          fx.setTaskFolders({ find: tfSvc.find, remove: tfSvc.remove });
          const temporaryId = ProjectId.make("project-r94d-temp-setup");
          const projectTemplate = fx.projects.get(SKILLS_PROJECT_ID)!;
          fx.projects.set(temporaryId, {
            ...projectTemplate,
            projectId: temporaryId,
            workspaceRoot: wtPath,
          });
          fx.setPolicy("tracked-changes");

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            const setup = yield* SkillSetup.SkillSetup;
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, scripts_json, created_at, updated_at
              ) VALUES (
                ${temporaryId}, 'R-94d Setup Project', ${wtPath}, '[]', ${SKILLS_AT}, ${SKILLS_AT}
              )
            `;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const authority = { session: SKILLS_SESSION, environmentId: SKILLS_ENV_ID };
            const preview = yield* setup.previewSetup({
              ...authority,
              destination: { kind: "registered", projectId: temporaryId },
              includeClaudeAlias: false,
            });
            expect(preview.status).toBe("ready");
            if (preview.status !== "ready") return;
            const setupResult = yield* setup.applySetup({
              ...authority,
              requestId: SkillOperationRequestId.make("req-r94d-setup"),
              reviewId: preview.reviewId,
            });
            expect(setupResult.operation.status).toBe("repair-required");

            fx.projects.set(temporaryId, {
              ...projectTemplate,
              projectId: temporaryId,
              workspaceRoot: wtPath,
              deletedAt: SKILLS_AT,
            });
            yield* sql`UPDATE projection_projects SET deleted_at = ${SKILLS_AT} WHERE project_id = ${temporaryId}`;
            NodeFS.renameSync(
              fx.path.join(wtPath, ".agents"),
              fx.path.join(fx.root, "saved-agents"),
            );

            // Repair-required Setup claim does NOT keep the checkout.
            const report = yield* cleanup.runNow;
            expect(report.counts.removed).toBe(1);
            expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtPath)).toBe(false);
          }).pipe(
            Effect.provide(
              SkillSetup.layer.pipe(
                Layer.provideMerge(
                  fx.buildRuntimeLayer({
                    wrapWorker: (base) => ({
                      ...base,
                      createSetupParent: (proof, expected) =>
                        base
                          .createSetupParent(proof, expected)
                          .pipe(
                            Effect.andThen(
                              Effect.fail(
                                new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                              ),
                            ),
                          ),
                    }),
                  }),
                ),
              ),
            ),
          );
        }

        // 2. Single worktree: pending Setup STILL keeps; once it becomes repair-required (without
        //    any Copy claim or slot) cleanup removes; but a nested Copy repair-required claim
        //    alongside a Setup repair-required claim STILL keeps!
        {
          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");
          const { wtPath: wtSetupOnly, threadShell: shellOnly } = yield* fx.addWorktree(
            "r94d-setup-only",
            ThreadId.make("thread-r94d-setup-only"),
          );
          const { wtPath: wtSetupPlusCopy, threadShell: shellPlusCopy } = yield* fx.addWorktree(
            "r94d-setup-plus-copy",
            ThreadId.make("thread-r94d-setup-plus-copy"),
          );
          fx.setThreads([shellOnly, shellPlusCopy]);

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const journal = yield* SkillJournal.SkillOperationJournal;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            const statOnly = NodeFS.lstatSync(wtSetupOnly, { bigint: true });
            const keysOnly = buildMaintenanceRootKeys({
              projectId: SKILLS_PROJECT_ID,
              canonicalCheckoutPath: NodeFS.realpathSync(wtSetupOnly),
              boundaryIdentity: { dev: statOnly.dev, ino: statOnly.ino },
            });
            const pendingSetup = yield* journal.reserve(
              {
                issuerSessionId: SKILLS_SESSION.sessionId,
                requestId: SkillOperationRequestId.make("req-r94d-pending-setup"),
                targetIdentity: SkillOperationTargetIdentity.make("skill:v1:r94d-pending-setup"),
                kind: "setup",
                preconditionDigest: "d".repeat(64),
                plan: { setupVersion: 1 },
                steps: [{ preimage: "before", postimage: "after", undo: null }],
              },
              {
                projectId: SKILLS_PROJECT_ID,
                claims: [
                  {
                    logicalRootKey: keysOnly.logicalRootKeys[0]!,
                    physicalRootKey: keysOnly.physicalRootKeys[0]!,
                    leafKey: null,
                  },
                ],
                checkLive: Effect.succeed(true),
              },
            );

            const statPlus = NodeFS.lstatSync(wtSetupPlusCopy, { bigint: true });
            const canonicalPlus = NodeFS.realpathSync(wtSetupPlusCopy);
            const keysPlus = buildMaintenanceRootKeys({
              projectId: SKILLS_PROJECT_ID,
              canonicalCheckoutPath: canonicalPlus,
              boundaryIdentity: { dev: statPlus.dev, ino: statPlus.ino },
            });
            const setupRepair = yield* journal.reserve(
              {
                issuerSessionId: SKILLS_SESSION.sessionId,
                requestId: SkillOperationRequestId.make("req-r94d-setup-repair-coexist"),
                targetIdentity: SkillOperationTargetIdentity.make("skill:v1:r94d-setup-coexist"),
                kind: "setup",
                preconditionDigest: "e".repeat(64),
                plan: { setupVersion: 1 },
                steps: [{ preimage: "before", postimage: "after", undo: null }],
              },
              {
                projectId: SKILLS_PROJECT_ID,
                claims: [
                  {
                    logicalRootKey: keysPlus.logicalRootKeys[1]!,
                    physicalRootKey: keysPlus.physicalRootKeys[1]!,
                    leafKey: null,
                  },
                ],
                checkLive: Effect.succeed(true),
              },
            );
            yield* journal.finish(setupRepair.operation.opId, "repair-required");

            const copyRepair = yield* journal.reserve(
              {
                issuerSessionId: SKILLS_SESSION.sessionId,
                requestId: SkillOperationRequestId.make("req-r94d-copy-repair-coexist"),
                targetIdentity: SkillOperationTargetIdentity.make("skill:v1:r94d-copy-coexist"),
                kind: "remove-copy",
                preconditionDigest: "f".repeat(64),
                plan: {
                  executorVersion: 1,
                  plan: {
                    copyVersion: 1,
                    witness: { boundaryPath: fx.path.join(canonicalPlus, "nested") },
                  },
                },
                steps: [{ preimage: "before", postimage: "after", undo: null }],
              },
              {
                projectId: ProjectId.make("project-r94d-nested-copy"),
                claims: [
                  {
                    logicalRootKey: "logical:v1:neutral:registered:r94d-nested-copy",
                    physicalRootKey: "physical:v1:neutral:dev:909:ino:910",
                    leafKey: "leaf-copy",
                  },
                ],
                checkLive: Effect.succeed(true),
              },
            );
            yield* journal.finish(copyRepair.operation.opId, "repair-required");

            // Pass 1: pending Setup keeps wtSetupOnly; Copy repair keeps wtSetupPlusCopy despite Setup repair.
            const pass1 = yield* cleanup.runNow;
            expect(pass1.counts.removed).toBe(0);
            expect(pass1.entries.find((e) => e.path === wtSetupOnly)).toMatchObject({
              outcome: "kept",
              reason: "A Skills operation is active in this checkout",
            });
            expect(pass1.entries.find((e) => e.path === wtSetupPlusCopy)).toMatchObject({
              outcome: "kept",
              reason: "A Skills operation requires repair in this checkout",
            });

            // Pass 2: once pendingSetup becomes repair-required, wtSetupOnly is removed while
            // wtSetupPlusCopy stays kept for its Copy repair claim.
            yield* journal.finish(pendingSetup.operation.opId, "repair-required");
            const pass2 = yield* cleanup.runNow;
            expect(pass2.counts.removed).toBe(1);
            expect(pass2.entries.find((e) => e.path === wtSetupOnly)).toMatchObject({
              outcome: "removed",
            });
            expect(NodeFS.existsSync(wtSetupOnly)).toBe(false);
            expect(pass2.entries.find((e) => e.path === wtSetupPlusCopy)).toMatchObject({
              outcome: "kept",
              reason: "A Skills operation requires repair in this checkout",
            });
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "refuses checkout-unregistered finish while a nested edited Copy quarantine remains, keeps the outer worktree across restart, and removes only after clearing the quarantine then acknowledging (R-96a)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const fx = yield* createSkillsMaintenanceFixture();
        fx.setPolicy("tracked-changes");
        const { wtPath: outer, threadShell: outerThread } = yield* fx.addWorktree(
          "r96a-outer",
          ThreadId.make("thread-r96a-outer"),
        );
        fx.setThreads([outerThread]);
        const nestedId = ProjectId.make("project-r96a-nested");
        const nested = fx.path.join(outer, "registered-child");
        yield* fx.fs.makeDirectory(fx.path.join(nested, ".agents", "skills"), { recursive: true });
        const projectTemplate = fx.projects.get(SKILLS_PROJECT_ID)!;
        fx.projects.set(nestedId, {
          ...projectTemplate,
          projectId: nestedId,
          workspaceRoot: nested,
        });

        let failDiscard = false;
        let failedOpId = "" as SkillOperationId;
        let nestedSlot = "";
        let undoDir = "";

        // Runtime 1: install Copy in nested project, introduce local edit, reviewed Remove with
        // overwriteEdited: true, fail at discard -> repair-required with intact quarantine holding edit.
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const cfg = yield* ServerConfig.ServerConfig;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at
            ) VALUES (
              ${nestedId}, 'R-96a Nested Project', ${nested}, '[]', ${SKILLS_AT}, ${SKILLS_AT}
            )
          `;
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r96a-e2e",
            componentId: "r96a-e2e",
            skillMd: "---\nname: r96a-e2e\ndescription: r96a\n---\n# original\n",
          });
          const authority = { session: SKILLS_SESSION, environmentId: SKILLS_ENV_ID };
          const instPrev = yield* placements.previewCopyInstall({
            ...authority,
            destination: { kind: "registered", projectId: nestedId },
            leaf: "r96a-e2e",
            ref,
          });
          expect(instPrev.status).toBe("ready");
          if (instPrev.status !== "ready") return;
          const installed = yield* placements.applyCopyInstall({
            ...authority,
            reviewId: instPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-e2e-install"),
          });
          expect(installed.operation.status).toBe("applied");

          // Person adds a local edit absent from the source package before Remove Preview.
          NodeFS.writeFileSync(
            fx.path.join(nested, ".agents", "skills", "r96a-e2e", "operator-only.txt"),
            "person-only local edit\n",
          );
          const store = yield* SkillPlacementStore;
          const placement = Option.getOrThrow(
            yield* store.findPlacementByLastOperationId(installed.operation.opId),
          );
          const remPrev = yield* placements.previewCopyRemove({
            ...authority,
            placementId: placement.placement.placementId,
            overwriteEdited: true,
          });
          expect(remPrev.status).toBe("ready");
          if (remPrev.status !== "ready") return;

          failDiscard = true;
          const remRes = yield* placements.applyCopyRemove({
            ...authority,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-e2e-remove"),
          });
          failDiscard = false;
          expect(remRes.operation.status).toBe("repair-required");
          failedOpId = remRes.operation.opId;
          nestedSlot = fx.path.join(nested, `.t3-skill-quarantine-${failedOpId}`);
          undoDir = fx.path.join(cfg.stateDir, "library", "undo", "v1", failedOpId);
          expect(
            NodeFS.readFileSync(fx.path.join(nestedSlot, "operator-only.txt"), "utf8"),
          ).toContain("person-only local edit");
          expect(NodeFS.existsSync(undoDir)).toBe(true);

          // Soft-delete the nested project registration.
          fx.projects.set(nestedId, {
            ...projectTemplate,
            projectId: nestedId,
            workspaceRoot: nested,
            deletedAt: SKILLS_AT,
          });
          yield* sql`UPDATE projection_projects SET deleted_at = ${SKILLS_AT} WHERE project_id = ${nestedId}`;

          // Acknowledge MUST be refused while quarantine remains, naming the quarantine path.
          const refusedAck = yield* placements.previewCopyRepair({
            ...authority,
            opId: failedOpId,
            disposition: "acknowledge",
          });
          expect(refusedAck.status).toBe("refused");
          if (refusedAck.status === "refused") {
            expect(refusedAck.reason).toBe("repair-manual-clear");
            expect(refusedAck.guidance).toContain(nestedSlot);
          }
          expect(NodeFS.existsSync(undoDir)).toBe(true);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (base) => ({
                ...base,
                dispatch: (job) =>
                  failDiscard && job.op === "discard"
                    ? Effect.fail(
                        new SkillWorker.SkillMutationWorkerError({ reason: "worker-lost" }),
                      )
                    : base.dispatch(job),
              }),
            }),
          ),
        );

        // Runtime 2 (restart on same SQLite DB & disk): outer worktree stays kept by the claim,
        // quarantine and Undo stay intact; after person clears quarantine, checkout-unregistered
        // acknowledge succeeds and the next sweep removes the outer worktree.
        yield* Effect.gen(function* () {
          const startup = yield* SkillStartup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* SkillJournal.SkillOperationJournal;
          const cleanup = yield* StorageCleanup.StorageCleanup;
          const authority = { session: SKILLS_SESSION, environmentId: SKILLS_ENV_ID };
          expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

          const keptAfterRestart = yield* cleanup.runNow;
          expect(keptAfterRestart.counts.removed).toBe(0);
          expect(keptAfterRestart.entries.find((e) => e.path === outer)).toMatchObject({
            outcome: "kept",
            reason: "A Skills operation requires repair in this checkout",
          });
          expect(
            NodeFS.readFileSync(fx.path.join(nestedSlot, "operator-only.txt"), "utf8"),
          ).toContain("person-only local edit");
          expect(NodeFS.existsSync(undoDir)).toBe(true);

          // Unsupported host fallback also refuses acknowledge while the quarantine remains!
          // (Verified here by clearing on supported host after proving refusal again post-restart.)
          const stillRefused = yield* placements.previewCopyRepair({
            ...authority,
            opId: failedOpId,
            disposition: "acknowledge",
          });
          expect(stillRefused.status).toBe("refused");
          if (stillRefused.status === "refused") {
            expect(stillRefused.reason).toBe("repair-manual-clear");
            expect(stillRefused.guidance).toContain(nestedSlot);
          }

          // Person clears the quarantine folder first -> acknowledge now succeeds as checkout-unregistered!
          NodeFS.rmSync(nestedSlot, { recursive: true, force: true });
          const readyAck = yield* placements.previewCopyRepair({
            ...authority,
            opId: failedOpId,
            disposition: "acknowledge",
          });
          expect(readyAck.status).toBe("ready");
          if (readyAck.status !== "ready") return;
          expect(readyAck.finishDisposition).toBe("checkout-unregistered");
          const appliedAck = yield* placements.applyCopyRepair({
            ...authority,
            reviewId: readyAck.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-e2e-ack"),
          });
          expect(appliedAck.operation.status).toBe("applied");
          expect((yield* journal.findById(failedOpId, { includePaths: false }))?.status).toBe(
            "retired",
          );
          expect(NodeFS.existsSync(undoDir)).toBe(false);

          // Next sweep removes the outer worktree cleanly.
          const removedAfterClearAndAck = yield* cleanup.runNow;
          expect(removedAfterClearAndAck.counts.removed).toBe(1);
          expect(removedAfterClearAndAck.entries.find((e) => e.path === outer)).toMatchObject({
            outcome: "removed",
          });
          expect(NodeFS.existsSync(outer)).toBe(false);
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "matches nested Copy claims by bounded filesystem identity walk across astral, rename, symlink, gone, bound, error, and Setup-exact cases (R-96b)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) return;

        const noUndoStep = [{ preimage: "before:0", postimage: "after:0", undo: null }];
        const reserveCopyClaim = (
          journal: SkillJournal.SkillOperationJournal["Service"],
          tag: string,
          boundaryPath: string,
          status: "pending" | "repair-required" = "repair-required",
        ) =>
          Effect.gen(function* () {
            const res = yield* journal.reserve(
              {
                kind: "remove-copy",
                targetIdentity: SkillOperationTargetIdentity.make(`${boundaryPath}/leaf-${tag}`),
                issuerSessionId: SKILLS_SESSION.sessionId,
                requestId: SkillOperationRequestId.make(`req-r96b-${tag}`),
                preconditionDigest: "a".repeat(64),
                plan: {
                  executorVersion: 1,
                  plan: { copyVersion: 1, mode: "remove-copy", witness: { boundaryPath } },
                },
                steps: noUndoStep,
              },
              {
                projectId: SKILLS_PROJECT_ID,
                claims: [
                  {
                    logicalRootKey: `logical:v1:neutral:registered:r96b-${tag}`,
                    physicalRootKey: `physical:v1:neutral:dev:999:ino:${tag}`,
                    leafKey: `leaf-${tag}`,
                  },
                ],
                checkLive: Effect.succeed(true),
              },
            );
            expect(res.kind).toBe("reserved");
            if (status === "repair-required") {
              yield* journal.finish(res.operation.opId, "repair-required");
            }
            return res.operation.opId;
          });

        // Probe volume case-sensitivity and NFC/NFD normalization behavior once.
        const probeFx = yield* createSkillsMaintenanceFixture();
        const probeCaseUpper = probeFx.path.join(probeFx.root, "Probe-Case");
        const probeCaseLower = probeFx.path.join(probeFx.root, "probe-case");
        NodeFS.mkdirSync(probeCaseUpper);
        const caseInsensitiveVolume =
          NodeFS.existsSync(probeCaseLower) &&
          NodeFS.lstatSync(probeCaseUpper).ino === NodeFS.lstatSync(probeCaseLower).ino;
        const probeNfc = probeFx.path.join(probeFx.root, "Probe-Caf\u00e9");
        const probeNfd = probeFx.path.join(probeFx.root, "Probe-Cafe\u0301");
        NodeFS.mkdirSync(probeNfc);
        const normalizingVolume =
          NodeFS.existsSync(probeNfd) &&
          NodeFS.lstatSync(probeNfc).ino === NodeFS.lstatSync(probeNfd).ino;

        type RowName =
          | "astral"
          | "case-rename"
          | "form-rename"
          | "case-distinct-siblings"
          | "via-link"
          | "string-prefix-sibling"
          | "claim-above"
          | "gone-boundary-inside"
          | "gone-boundary-outside"
          | "bound-exceeded-claims"
          | "bound-exceeded-depth"
          | "non-notfound-error"
          | "pending-setup-wrong-sibling";

        const rows: ReadonlyArray<RowName> = [
          "astral",
          "case-rename",
          "form-rename",
          "case-distinct-siblings",
          "via-link",
          "string-prefix-sibling",
          "claim-above",
          "gone-boundary-inside",
          "gone-boundary-outside",
          "bound-exceeded-claims",
          "bound-exceeded-depth",
          "non-notfound-error",
          "pending-setup-wrong-sibling",
        ];

        for (const row of rows) {
          if (row === "case-rename" && !caseInsensitiveVolume) {
            yield* Effect.logInfo("R-96b: skipping case-rename on case-sensitive volume");
            continue;
          }
          if (row === "form-rename" && !normalizingVolume) {
            yield* Effect.logInfo("R-96b: skipping form-rename on normalization-sensitive volume");
            continue;
          }
          if (row === "case-distinct-siblings" && caseInsensitiveVolume) {
            yield* Effect.logInfo(
              "R-96b: skipping case-distinct-siblings on case-insensitive volume",
            );
            continue;
          }

          const fx = yield* createSkillsMaintenanceFixture();
          fx.setPolicy("tracked-changes");

          yield* Effect.gen(function* () {
            const startup = yield* SkillStartup.SkillOperationStartup;
            const journal = yield* SkillJournal.SkillOperationJournal;
            const cleanup = yield* StorageCleanup.StorageCleanup;
            const sql = yield* SqlClient.SqlClient;
            expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

            if (row === "astral") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-\u{1f4da}",
                ThreadId.make("th-r96b-astral"),
              );
              const nested = fx.path.join(wtPath, "child");
              NodeFS.mkdirSync(nested, { recursive: true });
              yield* reserveCopyClaim(journal, "astral", nested);
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
              expect(NodeFS.existsSync(wtPath)).toBe(true);
            } else if (row === "case-rename") {
              const { wtPath, threadShell } = yield* fx.addWorktree(
                "r96b-Outer",
                ThreadId.make("th-r96b-case"),
              );
              const nestedBefore = fx.path.join(wtPath, "child");
              NodeFS.mkdirSync(nestedBefore, { recursive: true });
              yield* reserveCopyClaim(journal, "case-rename", nestedBefore);
              const renamed = fx.path.join(fx.worktreesDir, "r96b-outer");
              NodeFS.renameSync(wtPath, renamed);
              yield* fx.runGit(fx.repo, ["worktree", "repair", renamed]);
              fx.setThreads([{ ...threadShell, worktreePath: renamed }]);
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === renamed)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
            } else if (row === "form-rename") {
              const { wtPath, threadShell } = yield* fx.addWorktree(
                "r96b-Caf\u00e9",
                ThreadId.make("th-r96b-form"),
              );
              const nestedBefore = fx.path.join(wtPath, "child");
              NodeFS.mkdirSync(nestedBefore, { recursive: true });
              yield* reserveCopyClaim(journal, "form-rename", nestedBefore);
              const renamed = fx.path.join(fx.worktreesDir, "r96b-Cafe\u0301");
              NodeFS.renameSync(wtPath, renamed);
              yield* fx.runGit(fx.repo, ["worktree", "repair", renamed]);
              fx.setThreads([{ ...threadShell, worktreePath: renamed }]);
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === renamed)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
            } else if (row === "case-distinct-siblings") {
              const { wtPath: wtUpper } = yield* fx.addWorktree(
                "r96b-Upper",
                ThreadId.make("th-r96b-upper"),
              );
              const { wtPath: wtLower } = yield* fx.addWorktree(
                "r96b-upper",
                ThreadId.make("th-r96b-lower"),
              );
              const nested = fx.path.join(wtUpper, "child");
              NodeFS.mkdirSync(nested, { recursive: true });
              yield* reserveCopyClaim(journal, "case-upper", nested);
              const report = yield* cleanup.runNow;
              expect(report.entries.find((e) => e.path === wtUpper)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
              expect(report.entries.find((e) => e.path === wtLower)).toMatchObject({
                outcome: "removed",
              });
            } else if (row === "via-link") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-vialink",
                ThreadId.make("th-r96b-vialink"),
              );
              const nested = fx.path.join(wtPath, "child");
              NodeFS.mkdirSync(nested, { recursive: true });
              const alias = fx.path.join(fx.root, "alias-to-vialink");
              NodeFS.symlinkSync(wtPath, alias, "dir");
              yield* reserveCopyClaim(journal, "via-link", fx.path.join(alias, "child"));
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
            } else if (row === "string-prefix-sibling") {
              const { wtPath: wtShort } = yield* fx.addWorktree(
                "r96b-pref",
                ThreadId.make("th-r96b-pref"),
              );
              const { wtPath: wtLong } = yield* fx.addWorktree(
                "r96b-pref-2",
                ThreadId.make("th-r96b-pref2"),
              );
              const nested = fx.path.join(wtLong, "child");
              NodeFS.mkdirSync(nested, { recursive: true });
              yield* reserveCopyClaim(journal, "prefix-sibling", nested);
              const report = yield* cleanup.runNow;
              expect(report.entries.find((e) => e.path === wtShort)).toMatchObject({
                outcome: "removed",
              });
              expect(report.entries.find((e) => e.path === wtLong)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
            } else if (row === "claim-above") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-child-clean",
                ThreadId.make("th-r96b-above"),
              );
              yield* reserveCopyClaim(journal, "above", fx.worktreesDir);
              const report = yield* cleanup.runNow;
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "removed",
              });
            } else if (row === "gone-boundary-inside") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-gone-in",
                ThreadId.make("th-r96b-gone-in"),
              );
              yield* reserveCopyClaim(
                journal,
                "gone-in",
                fx.path.join(wtPath, "missing-dir", "gone-child"),
              );
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation requires repair in this checkout",
              });
            } else if (row === "gone-boundary-outside") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-gone-out",
                ThreadId.make("th-r96b-gone-out"),
              );
              yield* reserveCopyClaim(
                journal,
                "gone-out",
                fx.path.join(fx.root, "deleted-sibling", "gone-child"),
              );
              const report = yield* cleanup.runNow;
              expect(report.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "removed",
              });
            } else if (row === "bound-exceeded-claims") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-overflow",
                ThreadId.make("th-r96b-overflow"),
              );
              const claimPaths: string[] = [];
              for (let i = 0; i < 65; i += 1) {
                const p = fx.path.join(fx.root, `unrelated-claim-${String(i).padStart(3, "0")}`);
                NodeFS.mkdirSync(p, { recursive: true });
                claimPaths.push(p);
                yield* reserveCopyClaim(journal, `ov-${String(i).padStart(3, "0")}`, p);
              }
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              const entry = report.entries.find((e) => e.path === wtPath);
              expect(entry?.outcome).toBe("kept");
              expect(entry?.reason).toContain("Skills safety state could not be verified");
              expect(claimPaths.some((p) => entry?.reason?.includes(p) ?? false)).toBe(true);
            } else if (row === "bound-exceeded-depth") {
              const { wtPath } = yield* fx.addWorktree("r96b-deep", ThreadId.make("th-r96b-deep"));
              let deepDir = fx.path.join(fx.root, "deep");
              for (let i = 0; i < 50; i += 1) {
                deepDir = fx.path.join(deepDir, "a");
              }
              NodeFS.mkdirSync(deepDir, { recursive: true });
              yield* reserveCopyClaim(journal, "deep", deepDir);
              const report = yield* cleanup.runNow;
              expect(report.counts.removed).toBe(0);
              const entry = report.entries.find((e) => e.path === wtPath);
              expect(entry?.outcome).toBe("kept");
              expect(entry?.reason).toContain("Skills safety state could not be verified");
              expect(entry?.reason).toContain(deepDir);
            } else if (row === "non-notfound-error") {
              const { wtPath } = yield* fx.addWorktree(
                "r96b-eacces",
                ThreadId.make("th-r96b-eacces"),
              );
              const lockedParent = fx.path.join(fx.root, "locked-claim-parent");
              const lockedChild = fx.path.join(lockedParent, "child");
              NodeFS.mkdirSync(lockedChild, { recursive: true });
              yield* reserveCopyClaim(journal, "eacces", lockedChild);
              yield* Effect.acquireUseRelease(
                Effect.sync(() => NodeFS.chmodSync(lockedParent, 0o000)),
                () =>
                  Effect.gen(function* () {
                    const report = yield* cleanup.runNow;
                    expect(report.counts.removed).toBe(0);
                    const entry = report.entries.find((e) => e.path === wtPath);
                    expect(entry?.outcome).toBe("kept");
                    expect(entry?.reason).toContain("Skills safety state could not be verified");
                    expect(entry?.reason).toContain(lockedChild);
                  }),
                () => Effect.sync(() => NodeFS.chmodSync(lockedParent, 0o755)),
              );
            } else if (row === "pending-setup-wrong-sibling") {
              const { wtPath: wtSetupOrig } = yield* fx.addWorktree(
                "r96b-setup-orig",
                ThreadId.make("th-r96b-setup-orig"),
              );
              const { wtPath: wtWrongSibling } = yield* fx.addWorktree(
                "r96b-wrong-sibling",
                ThreadId.make("th-r96b-wrong-sibling"),
              );
              const setupProjectId = ProjectId.make("project-r96b-setup");
              const wrongChild = fx.path.join(wtWrongSibling, "child");
              NodeFS.mkdirSync(wrongChild, { recursive: true });
              const origStat = NodeFS.lstatSync(wtSetupOrig, { bigint: true });
              // Insert project initially repointed to wtWrongSibling/child while Setup claim belongs to wtSetupOrig's exact keys!
              yield* sql`
                INSERT INTO projection_projects (
                  project_id, title, workspace_root, scripts_json, created_at, updated_at
                ) VALUES (
                  ${setupProjectId}, 'Repointed Setup', ${wrongChild}, '[]', ${SKILLS_AT}, ${SKILLS_AT}
                )
              `;
              const setupRes = yield* journal.reserve(
                {
                  kind: "setup",
                  targetIdentity: SkillOperationTargetIdentity.make(`${wtSetupOrig}/setup`),
                  issuerSessionId: SKILLS_SESSION.sessionId,
                  requestId: SkillOperationRequestId.make("req-r96b-setup"),
                  preconditionDigest: "b".repeat(64),
                  plan: { executorVersion: 1, mode: "setup" },
                  steps: noUndoStep,
                },
                {
                  projectId: setupProjectId,
                  claims: [
                    {
                      logicalRootKey: `logical:v1:neutral:registered:${setupProjectId}`,
                      physicalRootKey: `physical:v1:neutral:dev:${origStat.dev}:ino:${origStat.ino}`,
                      leafKey: null,
                    },
                  ],
                  checkLive: Effect.succeed(true),
                },
              );
              expect(setupRes.kind).toBe("reserved");

              const report = yield* cleanup.runNow;
              expect(report.entries.find((e) => e.path === wtSetupOrig)).toMatchObject({
                outcome: "kept",
                reason: "A Skills operation is active in this checkout",
              });
              expect(report.entries.find((e) => e.path === wtWrongSibling)).toMatchObject({
                outcome: "removed",
              });
            }
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );

  it.live(
    "resolves Skills parent chains to their final target and lists root-aliased targets once on native and fallback hosts (R-96c)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        const swapId = "a".repeat(32);
        const swapLinkId = "b".repeat(32);
        const quarantineId = "c".repeat(32);
        const modes: ReadonlyArray<{
          readonly label: "native" | "fallback";
          readonly architecture: NodeJS.Architecture;
        }> = isSupportedWorkerHost(hostPlatform, hostArch)
          ? [
              { label: "native", architecture: hostArch },
              { label: "fallback", architecture: "ia32" },
            ]
          : [{ label: "fallback", architecture: "ia32" }];

        for (const mode of modes) {
          // 1. outside-then-inside: .agents -> external, external/skills -> wt/shared
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-out-in-${mode.label}`,
              ThreadId.make(`th-r96c-out-in-${mode.label}`),
            );
            const shared = fx.path.join(wtPath, "shared");
            const external = fx.path.join(fx.root, `ext-out-in-${mode.label}`);
            NodeFS.mkdirSync(shared, { recursive: true });
            NodeFS.mkdirSync(external, { recursive: true });
            NodeFS.symlinkSync(shared, fx.path.join(external, "skills"), "dir");
            NodeFS.symlinkSync(external, fx.path.join(wtPath, ".agents"), "dir");

            const swapDir = fx.path.join(shared, `.t3-skill-swap-${swapId}`);
            const swapLink = fx.path.join(shared, `.t3-skill-swap-${swapLinkId}`);
            NodeFS.mkdirSync(swapDir);

            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const keptDir = yield* cleanup.runNow;
              expect(keptDir.counts.removed).toBe(0);
              expect(keptDir.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "Leftover Skills operation files remain in this checkout",
              });

              // Swap symlink inside wt/shared is also caught.
              NodeFS.rmSync(swapDir, { recursive: true, force: true });
              NodeFS.symlinkSync(external, swapLink, "dir");
              const keptLink = yield* cleanup.runNow;
              expect(keptLink.counts.removed).toBe(0);
              expect(keptLink.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "Leftover Skills operation files remain in this checkout",
              });

              // Once cleared, wtPath removes cleanly while external stays untouched.
              NodeFS.rmSync(swapLink, { force: true });
              const removed = yield* cleanup.runNow;
              expect(removed.counts.removed).toBe(1);
              expect(NodeFS.existsSync(wtPath)).toBe(false);
              expect(NodeFS.existsSync(external)).toBe(true);
            }).pipe(Effect.provide(fx.buildRuntimeLayer({ architecture: mode.architecture })));
          }

          // 2. ancestor-reentry: worktree named "skills", .agents -> .. -> .agents/skills IS wtPath (listed ONCE!).
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              "skills",
              ThreadId.make(`th-r96c-ancestor-${mode.label}`),
            );
            const canonicalWt = NodeFS.realpathSync(wtPath);
            NodeFS.symlinkSync("..", fx.path.join(wtPath, ".agents"), "dir");
            const swapInRoot = fx.path.join(wtPath, `.t3-skill-swap-${swapId}`);
            NodeFS.mkdirSync(swapInRoot);

            let observing = false;
            let workerListCalls = 0;
            let rootReaddirs = 0;
            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const kept = yield* cleanup.runNow;
              observing = false;
              expect(kept.counts.removed).toBe(0);
              expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "Leftover Skills operation files remain in this checkout",
              });
              expect(workerListCalls + rootReaddirs).toBe(1);

              workerListCalls = 0;
              rootReaddirs = 0;
              NodeFS.rmSync(swapInRoot, { recursive: true, force: true });
              const removed = yield* cleanup.runNow;
              observing = false;
              expect(removed.counts.removed).toBe(1);
              expect(workerListCalls + rootReaddirs).toBe(1);
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  architecture: mode.architecture,
                  wrapJournal: (base) => ({
                    ...base,
                    findActiveClaimForRoots: (input) =>
                      base.findActiveClaimForRoots(input).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            observing = true;
                          }),
                        ),
                      ),
                  }),
                  wrapWorker: (base) => ({
                    ...base,
                    dispatch: (job) => {
                      if (job.op === "listLeftovers") workerListCalls += 1;
                      return base.dispatch(job);
                    },
                  }),
                  wrapFs: (baseFs) => ({
                    ...baseFs,
                    readDirectory: (directory, options) => {
                      if (observing && directory === canonicalWt) rootReaddirs += 1;
                      return baseFs.readDirectory(directory, options);
                    },
                  }),
                }),
              ),
            );
          }

          // 3 & 4. root-itself and root-with-slot: .agents/skills -> .. lists wtPath ONCE recognizing both quarantine and swap!
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-root-${mode.label}`,
              ThreadId.make(`th-r96c-root-${mode.label}`),
            );
            const canonicalWt = NodeFS.realpathSync(wtPath);
            NodeFS.mkdirSync(fx.path.join(wtPath, ".agents"), { recursive: true });
            NodeFS.symlinkSync("..", fx.path.join(wtPath, ".agents", "skills"), "dir");
            const qSlot = fx.path.join(wtPath, `.t3-skill-quarantine-${quarantineId}`);
            const sSlot = fx.path.join(wtPath, `.t3-skill-swap-${swapId}`);
            NodeFS.mkdirSync(qSlot);

            let observing = false;
            let workerListCalls = 0;
            let rootReaddirs = 0;
            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              // root-with-slot (quarantine) -> kept, listed ONCE.
              const keptQ = yield* cleanup.runNow;
              observing = false;
              expect(keptQ.counts.removed).toBe(0);
              expect(keptQ.entries.find((e) => e.path === wtPath)?.outcome).toBe("kept");
              expect(workerListCalls + rootReaddirs).toBe(1);

              // root-with-slot (swap) -> kept, listed ONCE.
              workerListCalls = 0;
              rootReaddirs = 0;
              NodeFS.rmSync(qSlot, { recursive: true, force: true });
              NodeFS.mkdirSync(sSlot);
              const keptS = yield* cleanup.runNow;
              observing = false;
              expect(keptS.counts.removed).toBe(0);
              expect(keptS.entries.find((e) => e.path === wtPath)?.outcome).toBe("kept");
              expect(workerListCalls + rootReaddirs).toBe(1);

              // root-itself (clean) -> removed, listed ONCE.
              workerListCalls = 0;
              rootReaddirs = 0;
              NodeFS.rmSync(sSlot, { recursive: true, force: true });
              const removed = yield* cleanup.runNow;
              observing = false;
              expect(removed.counts.removed).toBe(1);
              expect(workerListCalls + rootReaddirs).toBe(1);
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  architecture: mode.architecture,
                  wrapJournal: (base) => ({
                    ...base,
                    findActiveClaimForRoots: (input) =>
                      base.findActiveClaimForRoots(input).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            observing = true;
                          }),
                        ),
                      ),
                  }),
                  wrapWorker: (base) => ({
                    ...base,
                    dispatch: (job) => {
                      if (job.op === "listLeftovers") workerListCalls += 1;
                      return base.dispatch(job);
                    },
                  }),
                  wrapFs: (baseFs) => ({
                    ...baseFs,
                    readDirectory: (directory, options) => {
                      if (observing && directory === canonicalWt) rootReaddirs += 1;
                      return baseFs.readDirectory(directory, options);
                    },
                  }),
                }),
              ),
            );
          }

          // 5. outside: .agents -> external, external/skills stays outside -> skipped, wtPath removed, external untouched.
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-outside-${mode.label}`,
              ThreadId.make(`th-r96c-outside-${mode.label}`),
            );
            const external = fx.path.join(fx.root, `ext-outside-${mode.label}`);
            const externalSwap = fx.path.join(external, "skills", `.t3-skill-swap-${swapId}`);
            NodeFS.mkdirSync(externalSwap, { recursive: true });
            NodeFS.symlinkSync(external, fx.path.join(wtPath, ".agents"), "dir");

            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const removed = yield* cleanup.runNow;
              expect(removed.counts.removed).toBe(1);
              expect(NodeFS.existsSync(wtPath)).toBe(false);
              expect(NodeFS.existsSync(externalSwap)).toBe(true);
            }).pipe(Effect.provide(fx.buildRuntimeLayer({ architecture: mode.architecture })));
          }

          // 6. Setup layout (.agents/skills + .claude/skills -> ../.agents/skills): keeps present behavior & cost.
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-setup-${mode.label}`,
              ThreadId.make(`th-r96c-setup-${mode.label}`),
            );
            const agentsSkills = fx.path.join(wtPath, ".agents", "skills");
            NodeFS.mkdirSync(agentsSkills, { recursive: true });
            NodeFS.mkdirSync(fx.path.join(wtPath, ".claude"), { recursive: true });
            NodeFS.symlinkSync("../.agents/skills", fx.path.join(wtPath, ".claude", "skills"));
            const canonicalSkills = NodeFS.realpathSync(agentsSkills);

            let observing = false;
            let workerListCalls = 0;
            let skillsReaddirs = 0;
            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const removed = yield* cleanup.runNow;
              observing = false;
              expect(removed.counts.removed).toBe(1);
              if (mode.label === "native") {
                expect(workerListCalls).toBe(1);
                expect(skillsReaddirs).toBe(0);
              } else {
                expect(workerListCalls).toBe(0);
                expect(skillsReaddirs).toBe(1);
              }
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  architecture: mode.architecture,
                  wrapJournal: (base) => ({
                    ...base,
                    findActiveClaimForRoots: (input) =>
                      base.findActiveClaimForRoots(input).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            observing = true;
                          }),
                        ),
                      ),
                  }),
                  wrapWorker: (base) => ({
                    ...base,
                    dispatch: (job) => {
                      if (job.op === "listLeftovers") workerListCalls += 1;
                      return base.dispatch(job);
                    },
                  }),
                  wrapFs: (baseFs) => ({
                    ...baseFs,
                    readDirectory: (directory, options) => {
                      if (observing && directory === canonicalSkills) skillsReaddirs += 1;
                      return baseFs.readDirectory(directory, options);
                    },
                  }),
                }),
              ),
            );
          }

          // 7. dot-prefixed child inside: .agents/skills -> external/hop -> wt/..shared (isInside must not reject "..shared").
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-dotdot-child-${mode.label}`,
              ThreadId.make(`th-r96c-dotdot-child-${mode.label}`),
            );
            const canonicalWt = NodeFS.realpathSync(wtPath);
            const dotShared = fx.path.join(wtPath, "..shared");
            const external = fx.path.join(fx.root, `ext-dotdot-child-${mode.label}`);
            const hop = fx.path.join(external, "hop");
            const dotSwapId = "0123456789abcdef0123456789abcdef";
            const dotSwapDir = fx.path.join(dotShared, `.t3-skill-swap-${dotSwapId}`);
            const dotPayload = fx.path.join(dotSwapDir, "payload.txt");
            NodeFS.mkdirSync(dotSwapDir, { recursive: true });
            NodeFS.writeFileSync(dotPayload, "dot-shared-payload\n", "utf8");
            NodeFS.mkdirSync(external, { recursive: true });
            NodeFS.symlinkSync(dotShared, hop, "dir");
            NodeFS.mkdirSync(fx.path.join(wtPath, ".agents"), { recursive: true });
            NodeFS.symlinkSync(hop, fx.path.join(wtPath, ".agents", "skills"), "dir");

            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              const fs = yield* FileSystem.FileSystem;
              const worker = yield* SkillWorker.SkillMutationWorker;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const wtStat = yield* fs.lstat(canonicalWt);
              const observed = yield* observeBoundarySlots({
                boundary: {
                  path: canonicalWt,
                  identity: { dev: wtStat.dev, ino: Option.getOrThrow(wtStat.ino) },
                },
                fs,
                path: fx.path,
                hostPlatform,
                hostArchitecture: mode.architecture,
                worker,
              });
              expect(observed.kind).toBe("ok");
              if (observed.kind === "ok") {
                expect(observed.slots.map((slot) => slot.path)).toEqual([
                  fx.path.join(canonicalWt, "..shared", `.t3-skill-swap-${dotSwapId}`),
                ]);
              }

              const kept = yield* cleanup.runNow;
              expect(kept.counts.removed).toBe(0);
              expect(kept.entries.find((e) => e.path === wtPath)).toMatchObject({
                outcome: "kept",
                reason: "Leftover Skills operation files remain in this checkout",
              });
              expect(NodeFS.readFileSync(dotPayload, "utf8")).toBe("dot-shared-payload\n");

              NodeFS.rmSync(dotSwapDir, { recursive: true, force: true });
              const removed = yield* cleanup.runNow;
              expect(removed.counts.removed).toBe(1);
              expect(NodeFS.existsSync(wtPath)).toBe(false);
              expect(NodeFS.existsSync(external)).toBe(true);
            }).pipe(Effect.provide(fx.buildRuntimeLayer({ architecture: mode.architecture })));
          }

          // 8. real parent traversal (../sibling) stays outside: skipped, wtPath removed, sibling untouched.
          {
            const fx = yield* createSkillsMaintenanceFixture();
            fx.setPolicy("tracked-changes");
            const { wtPath } = yield* fx.addWorktree(
              `r96c-parent-traversal-${mode.label}`,
              ThreadId.make(`th-r96c-parent-traversal-${mode.label}`),
            );
            const canonicalWt = NodeFS.realpathSync(wtPath);
            const sibling = fx.path.join(fx.path.dirname(wtPath), `r96c-sibling-${mode.label}`);
            const external = fx.path.join(fx.root, `ext-parent-traversal-${mode.label}`);
            const hop = fx.path.join(external, "hop");
            const sibSwapId = "0123456789abcdef0123456789abcdef";
            const sibSwapDir = fx.path.join(sibling, `.t3-skill-swap-${sibSwapId}`);
            const sibPayload = fx.path.join(sibSwapDir, "payload.txt");
            NodeFS.mkdirSync(sibSwapDir, { recursive: true });
            NodeFS.writeFileSync(sibPayload, "sibling-payload\n", "utf8");
            NodeFS.mkdirSync(external, { recursive: true });
            NodeFS.symlinkSync(sibling, hop, "dir");
            NodeFS.mkdirSync(fx.path.join(wtPath, ".agents"), { recursive: true });
            NodeFS.symlinkSync(hop, fx.path.join(wtPath, ".agents", "skills"), "dir");

            yield* Effect.gen(function* () {
              const startup = yield* SkillStartup.SkillOperationStartup;
              const cleanup = yield* StorageCleanup.StorageCleanup;
              const fs = yield* FileSystem.FileSystem;
              const worker = yield* SkillWorker.SkillMutationWorker;
              expect((yield* startup.classifyOnStart()).readiness).toBe("ready");

              const canonicalSibling = NodeFS.realpathSync(sibling);
              expect(
                fx.path.relative(canonicalWt, canonicalSibling).startsWith(`..${fx.path.sep}`),
              ).toBe(true);

              const wtStat = yield* fs.lstat(canonicalWt);
              const observed = yield* observeBoundarySlots({
                boundary: {
                  path: canonicalWt,
                  identity: { dev: wtStat.dev, ino: Option.getOrThrow(wtStat.ino) },
                },
                fs,
                path: fx.path,
                hostPlatform,
                hostArchitecture: mode.architecture,
                worker,
              });
              expect(observed).toEqual({ kind: "ok", slots: [] });

              const removed = yield* cleanup.runNow;
              expect(removed.counts.removed).toBe(1);
              expect(NodeFS.existsSync(wtPath)).toBe(false);
              expect(NodeFS.readFileSync(sibPayload, "utf8")).toBe("sibling-payload\n");
            }).pipe(Effect.provide(fx.buildRuntimeLayer({ architecture: mode.architecture })));
          }
        }
      }).pipe(Effect.provide(skillsTestBaseLayer)),
  );
});
