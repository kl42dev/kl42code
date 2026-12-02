// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local Git fixture setup.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous fixture inspection and directory mutation for race/crash tests.
import * as NodeFS from "node:fs";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import {
  SkillOperationId,
  SkillOperationRefusalReason,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Tree from "./SkillMutationTree.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import * as Setup from "./skillSetup.ts";

const ENV_ID = EnvironmentId.make("env-setup-test");
const PROJECT_1 = ProjectId.make("project-setup-1");
const PROJECT_2 = ProjectId.make("project-setup-2");
const THREAD_1 = ThreadId.make("thread-setup-1");
const SESSION_1 = AuthSessionId.make("session-setup-1");
const SESSION_2 = AuthSessionId.make("session-setup-2");
const AT = "2026-12-02T10:00:00.000Z";

const FULL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
] as const;

const READ_ONLY_SCOPES = [AuthOrchestrationReadScope, AuthFilesystemReadScope] as const;

const ordinarySession = (
  sessionId = SESSION_1,
  scopes: ReadonlyArray<(typeof FULL_SCOPES)[number]> = FULL_SCOPES,
): Target.SkillMutationSession => ({
  sessionId,
  scopes,
  authority: "ordinary",
});

const isPosixHost = Effect.all([HostProcess.Platform, HostProcess.Architecture]).pipe(
  Effect.map(([platform, arch]) => WorkerMain.isSupportedWorkerHost(platform, arch)),
);

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  }).trim();

const initGitRepo = (repoPath: string) => {
  NodeFS.mkdirSync(repoPath, { recursive: true });
  git(repoPath, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(`${repoPath}/README.md`, "setup fixture\n");
  git(repoPath, "add", "README.md");
  git(repoPath, "commit", "-qm", "Initial commit");
};

const sqlFailure = (message = "injected sql failure") =>
  new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error(message) }) });

type TreeError = Effect.Error<ReturnType<Tree.SkillMutationTree["Service"]["createSetupParent"]>>;

const mapTreeErrorToWorkerError = (error: TreeError): Worker.SkillMutationWorkerError =>
  new Worker.SkillMutationWorkerError(
    error.cause !== undefined
      ? { reason: error.reason, cause: error.cause }
      : { reason: error.reason },
  );

type HarnessOptions = {
  readonly dbPath?: string;
  readonly root?: string;
  readonly home?: string;
  readonly repo?: string;
  readonly baseDir?: string;
  readonly copyMask?: number;
  readonly useRealWorker?: boolean;
  readonly workerLaunchUmask027?: boolean;
  readonly platformOverride?: NodeJS.Platform;
  readonly initGit?: boolean;
  readonly inspectGit?: (input: VcsProcess.VcsProcessInput) => void;
  readonly wrapWorker?: (
    base: Worker.SkillMutationWorker["Service"],
  ) => Worker.SkillMutationWorker["Service"];
  readonly wrapJournal?: (
    base: Journal.SkillOperationJournal["Service"],
  ) => Journal.SkillOperationJournal["Service"];
  readonly skipStart?: boolean;
};

const makeSetupHarness = Effect.fn("skillSetup.testHarness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root =
    options.root ??
    (yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-setup-" })));
  const home = options.home ?? path.join(root, "home");
  const repo = options.repo ?? path.join(root, "repo");
  const baseDir = options.baseDir ?? path.join(root, "t3");
  const dbPath = options.dbPath ?? path.join(root, "statev2.sqlite");

  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.mkdirSync(repo, { recursive: true });
  if (options.initGit) {
    initGitRepo(repo);
  }

  const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
  );

  const threads = new Map<ThreadId, OrchestrationV2AppThread>();
  const projectionStoreLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (threadId) => Effect.sync(() => threads.get(threadId) ?? null),
  });
  const taskFolderStoreLayer = Layer.mock(TaskFolderStore)({
    findContaining: () => Effect.succeed(null),
  });

  const vcsLayer =
    options.inspectGit === undefined
      ? VcsProcess.layer
      : Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.VcsProcess, (vcs) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.sync(() => options.inspectGit?.(input)).pipe(Effect.andThen(vcs.run(input))),
            }),
          ),
        ).pipe(Layer.provide(VcsProcess.layer));

  const workerEvents: Array<Worker.SkillMutationWorkerEvent> = [];
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const baseLaunch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });

  const treeBackedWorkerLayer = Layer.effect(
    Worker.SkillMutationWorker,
    Effect.gen(function* () {
      const tree = yield* Tree.SkillMutationTree;
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      const ensureHost = <A>(effect: Effect.Effect<A, TreeError>) =>
        WorkerMain.isSupportedWorkerHost(platform, architecture)
          ? Effect.mapError(effect, mapTreeErrorToWorkerError)
          : Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));

      const service: Worker.SkillMutationWorker["Service"] = {
        publishCopy: (proof, expected, operationId, plan) =>
          ensureHost(tree.publishCopy(proof, expected, operationId, plan)),
        observe: (...args) => ensureHost(tree.observe(...args)),
        createSetupParent: (proof, expected) => ensureHost(tree.createSetupParent(proof, expected)),
        createSetupClaudeParent: (proof, expected) =>
          ensureHost(tree.createSetupClaudeParent(proof, expected)),
        createSetupClaudeAlias: (proof, expected, claudeParent) =>
          ensureHost(tree.createSetupClaudeAlias(proof, expected, claudeParent)),
        removeSetupClaudeAlias: (proof, claudeParent, expected) =>
          ensureHost(tree.removeSetupClaudeAlias(proof, claudeParent, expected)),
        removeSetupDirectory: (proof, target, expected) =>
          ensureHost(tree.removeSetupDirectory(proof, target, expected)),
        observeSetup: (proof, opts) => ensureHost(tree.observeSetup(proof, opts)),
        dispatch: (job) => {
          const decoded = WorkerMain.decodeWorkerJob(job);
          if (!decoded.ok) {
            return Effect.fail(new Worker.SkillMutationWorkerError({ reason: decoded.reason }));
          }
          const validJob = decoded.job;
          switch (validJob.op) {
            case "publishCopy":
              return service.publishCopy(
                validJob.proof as never,
                validJob.expected,
                validJob.operationId,
                validJob.plan,
              );
            case "observe":
              return service.observe(validJob.proof as never, validJob.slot as never);
            case "quarantine":
              return ensureHost(
                tree.quarantine(validJob.proof as never, validJob.expected, validJob.operationId),
              );
            case "restore":
              return ensureHost(
                tree.restore(
                  validJob.proof as never,
                  validJob.expected,
                  validJob.operationId,
                  validJob.quarantined,
                ),
              );
            case "discard":
              return ensureHost(
                tree.discard(validJob.proof as never, validJob.expected, validJob.operationId),
              );
            case "listLeftovers":
              return ensureHost(tree.listLeftovers(validJob.proof as never));
            case "createSetupParent":
              return service.createSetupParent(validJob.proof as never, validJob.expected);
            case "createSetupClaudeParent":
              return service.createSetupClaudeParent(validJob.proof as never, validJob.expected);
            case "createSetupClaudeAlias":
              return service.createSetupClaudeAlias(
                validJob.proof as never,
                validJob.expected,
                validJob.claudeParent,
              );
            case "removeSetupClaudeAlias":
              return service.removeSetupClaudeAlias(
                validJob.proof as never,
                validJob.claudeParent,
                validJob.expected,
              );
            case "removeSetupDirectory":
              return service.removeSetupDirectory(
                validJob.proof as never,
                validJob.target,
                validJob.expected,
              );
            case "observeSetup":
              return service.observeSetup(
                validJob.proof as never,
                validJob.includeClaude === undefined
                  ? undefined
                  : { includeClaude: validJob.includeClaude },
              );
          }
        },
      };
      return Worker.SkillMutationWorker.of(service);
    }),
  ).pipe(
    Layer.provide(
      Tree.layer.pipe(Layer.provide(Layer.succeed(Tree.SkillCopyMask, options.copyMask ?? 0o027))),
    ),
  );

  const realWorkerLayer = Worker.layer.pipe(
    Layer.provide(
      Layer.succeed(Worker.SkillMutationWorkerConfig, {
        ...(options.workerLaunchUmask027
          ? {
              launch: () => ({
                command: "/bin/sh",
                args: [
                  "-c",
                  'umask 027 && exec "$@"',
                  "sh",
                  baseLaunch.command,
                  ...baseLaunch.args,
                ],
                cwd: baseLaunch.cwd,
                env: baseLaunch.env,
              }),
            }
          : {}),
        onEvent: (event) => workerEvents.push(event),
      }),
    ),
  );

  const baseWorkerLayer = options.useRealWorker ? realWorkerLayer : treeBackedWorkerLayer;
  const workerLayer = options.wrapWorker
    ? Layer.effect(
        Worker.SkillMutationWorker,
        Effect.map(Worker.SkillMutationWorker, options.wrapWorker),
      ).pipe(Layer.provide(baseWorkerLayer))
    : baseWorkerLayer;

  const baseDeps = Layer.mergeAll(
    sqlLayer,
    ServerConfig.layerTest(root, baseDir),
    Layer.succeed(HostProcess.HomeDirectory, home),
    ...(options.platformOverride
      ? [Layer.succeed(HostProcess.Platform, options.platformOverride)]
      : []),
    PlatformNodeCrypto.layer,
    vcsLayer,
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(baseDeps));
  const journalLayer = (
    options.wrapJournal
      ? Layer.effect(
          Journal.SkillOperationJournal,
          Effect.map(Journal.SkillOperationJournal, options.wrapJournal),
        ).pipe(Layer.provide(Journal.layer))
      : Journal.layer
  ).pipe(Layer.provide(baseDeps));

  const coreLayer = Layer.mergeAll(
    baseDeps,
    projectStoreLayer,
    projectionStoreLayer,
    taskFolderStoreLayer,
    journalLayer,
    Reviews.layer,
    workerLayer.pipe(Layer.provide(baseDeps)),
    Target.layer.pipe(
      Layer.provide(
        Layer.mergeAll(baseDeps, projectStoreLayer, projectionStoreLayer, taskFolderStoreLayer),
      ),
    ),
  );

  const configLayer = Layer.effect(
    Startup.SkillOperationExecutorConfig,
    Effect.map(Setup.makeSetupStartupObserver, (setupObserver) => ({
      startupInspectors: { setup: setupObserver },
    })),
  ).pipe(Layer.provide(coreLayer));

  const startupLayer = Startup.layer.pipe(Layer.provide(Layer.mergeAll(coreLayer, configLayer)));
  const executorLayer = Executor.layer.pipe(
    Layer.provide(Layer.mergeAll(coreLayer, configLayer, startupLayer)),
  );
  const setupLayer = Setup.layer.pipe(Layer.provide(Layer.mergeAll(coreLayer, executorLayer)));

  const fullLayer = Layer.mergeAll(coreLayer, startupLayer, executorLayer, setupLayer);
  const ctx = yield* Layer.build(fullLayer);

  const sql = yield* Effect.provide(SqlClient.SqlClient, ctx);
  const projectStore = yield* Effect.provide(ProjectStore.ProjectStoreV2, ctx);
  const journal = yield* Effect.provide(Journal.SkillOperationJournal, ctx);
  const reviews = yield* Effect.provide(Reviews.SkillOperationReviews, ctx);
  const worker = yield* Effect.provide(Worker.SkillMutationWorker, ctx);
  const target = yield* Effect.provide(Target.SkillMutationTarget, ctx);
  const startup = yield* Effect.provide(Startup.SkillOperationStartup, ctx);
  const executor = yield* Effect.provide(Executor.SkillOperationExecutor, ctx);
  const setup = yield* Effect.provide(Setup.SkillSetup, ctx);

  const upsertProject = (
    projectId: ProjectId,
    workspaceRoot: string,
    deletedAt: string | null = null,
  ) =>
    sql`
      INSERT OR REPLACE INTO projection_projects (
        project_id,
        title,
        has_custom_title,
        workspace_root,
        default_model_selection_json,
        default_thread_env_mode,
        auto_pull,
        favicon_path,
        project_icon_json,
        scripts_json,
        tracked_folders_json,
        pinned_at,
        archived_at,
        created_at,
        updated_at,
        deleted_at
      )
      VALUES (
        ${projectId},
        ${`Project ${projectId}`},
        0,
        ${workspaceRoot},
        NULL,
        NULL,
        0,
        NULL,
        NULL,
        '[]',
        '[]',
        NULL,
        NULL,
        ${AT},
        ${AT},
        ${deletedAt}
      )
    `.pipe(Effect.asVoid);

  if (options.root === undefined) {
    yield* upsertProject(PROJECT_1, repo);
  }

  if (!options.skipStart) {
    const startReport = yield* startup.classifyOnStart();
    assert.strictEqual(startReport.readiness, "ready");
  }

  return {
    root,
    home,
    repo,
    baseDir,
    dbPath,
    path,
    fs,
    sql,
    projectStore,
    threads,
    upsertProject,
    journal,
    reviews,
    worker,
    workerEvents,
    target,
    startup,
    executor,
    setup,
  };
});

describe("skillSetup", () => {
  it.effect(
    "enforces parent-missing, worktree exclusion, no personal Claude alias, and subdirectory neutral-only Setup",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const gitCalls: VcsProcess.VcsProcessInput[] = [];
        const h = yield* makeSetupHarness({
          initGit: true,
          inspectGit: (input) => gitCalls.push(input),
        });
        const session = ordinarySession();

        // Missing neutral parent answers parent-missing on proveDestination (env, registered, worktree).
        const worktree = h.path.join(h.root, "wt-missing");
        git(h.repo, "worktree", "add", "-q", "-b", "wt-missing-branch", worktree);
        h.threads.set(THREAD_1, {
          id: THREAD_1,
          projectId: PROJECT_1,
          worktreePath: worktree,
          deletedAt: null,
        } as OrchestrationV2AppThread);

        for (const dest of [
          { kind: "environment" } as const,
          { kind: "registered", projectId: PROJECT_1 } as const,
          { kind: "checkout", projectId: PROJECT_1, threadId: THREAD_1 } as const,
        ]) {
          const destErr = yield* Effect.flip(h.target.proveDestination(session, dest, "demo"));
          assert.strictEqual(destErr.reason, "parent-missing");
        }

        // Worktree Setup is never allowed: answers parent-missing with guidance when absent, worktree-setup-unsupported when present.
        const wtMissingPreview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "checkout", projectId: PROJECT_1, threadId: THREAD_1 },
          includeClaudeAlias: false,
        });
        assert.deepStrictEqual(wtMissingPreview, {
          status: "refused",
          reason: "parent-missing",
          guidance: Setup.WORKTREE_PARENT_MISSING_GUIDANCE,
        });

        NodeFS.mkdirSync(h.path.join(worktree, ".agents", "skills"), { recursive: true });
        const wtPresentPreview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "checkout", projectId: PROJECT_1, threadId: THREAD_1 },
          includeClaudeAlias: false,
        });
        assert.deepStrictEqual(wtPresentPreview, {
          status: "refused",
          reason: "worktree-setup-unsupported",
          guidance: Setup.WORKTREE_SETUP_UNSUPPORTED_GUIDANCE,
        });

        // No automatic or personal Claude alias for environment destination.
        const personalClaude = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(personalClaude, {
          status: "refused",
          reason: "claude-alias-unsupported",
        });

        // Registered subdirectory of an outer Git repo: neutral-only works without touching outer Git; Claude alias refuses.
        const subDir = h.path.join(h.repo, "packages", "sub-project");
        NodeFS.mkdirSync(subDir, { recursive: true });
        yield* h.upsertProject(PROJECT_2, subDir);
        const gitCallsBefore = gitCalls.length;
        const subClaude = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "registered", projectId: PROJECT_2 },
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(subClaude, {
          status: "refused",
          reason: "claude-alias-requires-owned-git",
        });
        assert.strictEqual(gitCalls.length, gitCallsBefore);

        const subNeutral = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "registered", projectId: PROJECT_2 },
          includeClaudeAlias: false,
        });
        assert.strictEqual(subNeutral.status, "ready");
        if (subNeutral.status !== "ready") return;
        assert.deepStrictEqual(subNeutral.steps, ["create-agents", "create-agents-skills"]);
        const applied = yield* h.setup.applySetup({
          session,
          environmentId: ENV_ID,
          reviewId: subNeutral.reviewId,
          requestId: SkillOperationRequestId.make("req-sub-setup"),
        });
        assert.strictEqual(applied.operation.status, "applied");
        assert.strictEqual(gitCalls.length, gitCallsBefore);
        assert.isTrue(NodeFS.lstatSync(h.path.join(subDir, ".agents", "skills")).isDirectory());

        // Unsupported host refuses at Preview with zero review issued.
        const winHarness = yield* makeSetupHarness({ platformOverride: "win32" });
        const winPreview = yield* winHarness.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: false,
        });
        assert.deepStrictEqual(winPreview, {
          status: "refused",
          reason: "unsupported-platform",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles tracked existing alias without ownership and refuses core.symlinks=false, real dirs, foreign, untracked, and staged aliases",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const h = yield* makeSetupHarness({ initGit: true });
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;
        const claudeDir = h.path.join(h.repo, ".claude");
        const claudeSkills = h.path.join(claudeDir, "skills");

        // core.symlinks = false refuses.
        git(h.repo, "config", "core.symlinks", "false");
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "core-symlinks-disabled" },
        );
        git(h.repo, "config", "--unset", "core.symlinks");

        // Symlink .claude refuses without following.
        const outside = h.path.join(h.root, "outside-claude");
        NodeFS.mkdirSync(outside);
        NodeFS.symlinkSync(outside, claudeDir);
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "symlink" },
        );
        NodeFS.unlinkSync(claudeDir);

        // Conflicting real directory .claude/skills refuses.
        NodeFS.mkdirSync(claudeSkills, { recursive: true });
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "claude-directory-conflict" },
        );
        NodeFS.rmdirSync(claudeSkills);

        // Installed foreign alias refuses.
        NodeFS.symlinkSync("../other/skills", claudeSkills);
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "claude-foreign-alias" },
        );
        // Staged incompatible alias refuses.
        git(h.repo, "add", "--", ".claude/skills");
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "claude-foreign-alias" },
        );
        NodeFS.unlinkSync(claudeSkills);
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "claude-staged-conflict" },
        );
        git(h.repo, "reset", "-q", "--", ".claude/skills");

        // Untracked matching alias refuses rather than adopting without Git tracking.
        NodeFS.symlinkSync("../.agents/skills", claudeSkills);
        assert.deepStrictEqual(
          yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          }),
          { status: "refused", reason: "claude-foreign-alias" },
        );

        // Once tracked in Git (even while dangling because .agents/skills does not exist yet),
        // Setup is satisfied for Claude without ownership and creates only .agents and .agents/skills.
        git(h.repo, "add", "--", ".claude/skills");
        git(h.repo, "commit", "-qm", "Track matching claude alias");
        const preview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: true,
        });
        assert.strictEqual(preview.status, "ready");
        if (preview.status !== "ready") return;
        assert.isTrue(preview.claudeAliasSatisfiedByTracked);
        assert.deepStrictEqual(preview.steps, ["create-agents", "create-agents-skills"]);

        const applied = yield* h.setup.applySetup({
          session,
          environmentId: ENV_ID,
          reviewId: preview.reviewId,
          requestId: SkillOperationRequestId.make("req-tracked-alias"),
        });
        assert.strictEqual(applied.operation.status, "applied");
        assert.lengthOf(applied.operation.steps, 2);

        // Second preview is already-satisfied with no review token.
        const secondPreview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: true,
        });
        assert.deepStrictEqual(secondPreview, {
          status: "already-satisfied",
          targetIdentity: preview.targetIdentity,
          projectId: PROJECT_1,
          includeClaudeAlias: true,
          claudeAliasSatisfiedByTracked: true,
        });

        // Undo removes ONLY .agents/skills and .agents, leaving tracked .claude/skills untouched.
        const undoPreview = yield* h.setup.previewUndoSetup({
          session,
          environmentId: ENV_ID,
          opId: applied.operation.opId,
        });
        assert.strictEqual(undoPreview.status, "ready");
        if (undoPreview.status !== "ready") return;
        assert.deepStrictEqual(undoPreview.steps, ["remove-agents-skills", "remove-agents"]);
        const undone = yield* h.setup.applyUndoSetup({
          session,
          environmentId: ENV_ID,
          reviewId: undoPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-undo-tracked-alias"),
        });
        assert.strictEqual(undone.operation.status, "applied");
        assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".agents")));
        assert.strictEqual(NodeFS.readlinkSync(claudeSkills), "../.agents/skills");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs full Setup and Undo Setup through the real worker child with umask 027 and atomic undo recording",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const h = yield* makeSetupHarness({
            initGit: true,
            useRealWorker: true,
            workerLaunchUmask027: true,
          });
          const session = ordinarySession();
          const platform = yield* HostProcess.Platform;
          if (platform === "linux") {
            NodeFS.chmodSync(h.repo, 0o2775);
          }

          // Registered project Setup with explicit Claude alias.
          const preview = yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: { kind: "registered", projectId: PROJECT_1 },
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, [
            "create-agents",
            "create-agents-skills",
            "create-claude",
            "create-claude-skills",
          ]);
          // Preview does not spawn the worker.
          assert.lengthOf(h.workerEvents, 0);

          const applied = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-setup"),
          });
          assert.strictEqual(applied.receipt, "reserved");
          assert.strictEqual(applied.operation.status, "applied");
          assert.lengthOf(applied.operation.steps, 4);
          for (const step of applied.operation.steps) {
            assert.strictEqual(step.state, "done");
            assert.strictEqual(step.receipt?.kind, "setup");
          }

          const expectedMaskBits = platform === "linux" ? 0o2750 : 0o750;
          const modeMask = platform === "linux" ? 0o2777 : 0o777;
          for (const rel of [".agents", ".agents/skills", ".claude"]) {
            assert.strictEqual(
              NodeFS.lstatSync(h.path.join(h.repo, rel)).mode & modeMask,
              expectedMaskBits,
            );
          }
          assert.strictEqual(
            NodeFS.readlinkSync(h.path.join(h.repo, ".claude", "skills")),
            "../.agents/skills",
          );

          // Exact same-key replay returns existing without a second worker write.
          const settledBeforeReplay = h.workerEvents.filter((e) => e.type === "settled").length;
          const replay = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-setup"),
          });
          assert.strictEqual(replay.receipt, "existing");
          assert.strictEqual(replay.operation.opId, applied.operation.opId);
          assert.strictEqual(
            h.workerEvents.filter((e) => e.type === "settled").length,
            settledBeforeReplay,
          );

          // Undo Setup from a different ordinary session removes all 4 owned components and records undoneByOpId.
          const otherSession = ordinarySession(SESSION_2);
          const undoPreview = yield* h.setup.previewUndoSetup({
            session: otherSession,
            environmentId: ENV_ID,
            opId: applied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready");
          if (undoPreview.status !== "ready") return;
          assert.deepStrictEqual(undoPreview.steps, [
            "remove-claude-skills",
            "remove-claude",
            "remove-agents-skills",
            "remove-agents",
          ]);

          const undone = yield* h.setup.applyUndoSetup({
            session: otherSession,
            environmentId: ENV_ID,
            reviewId: undoPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-real-undo"),
          });
          assert.strictEqual(undone.operation.status, "applied");
          assert.strictEqual(undone.operation.undoOfOpId, applied.operation.opId);
          for (const step of undone.operation.steps) {
            assert.strictEqual(step.state, "done");
            assert.deepStrictEqual(step.receipt, { version: 1, kind: "absent" });
          }
          assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".agents")));
          assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".claude")));

          const originalAfterUndo = yield* h.journal.findById(applied.operation.opId, {
            includePaths: true,
          });
          assert.strictEqual(originalAfterUndo?.undoneByOpId, undone.operation.opId);

          // Second Undo preview refuses already-undone.
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({
              session: otherSession,
              environmentId: ENV_ID,
              opId: applied.operation.opId,
            }),
            { status: "refused", reason: "already-undone" },
          );

          // One worker child reused with one umask sample across Setup and Undo.
          const spawns = h.workerEvents.filter((e) => e.type === "spawn");
          assert.lengthOf(spawns, 1);
          assert.strictEqual(spawns[0]!.copyMaskProbes, 1);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "enforces null-leaf claim mutual exclusion in both directions, across remount device change, and across aliased projects, while keeping busy reviews valid",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const h = yield* makeSetupHarness({ initGit: true });
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        // 1. Setup blocks leaf reservation, and leaf reservation blocks Setup (both directions).
        const provedSetup = yield* h.target.proveSetup(session, registered);
        const setupClaims = Setup.buildSetupClaims(provedSetup, [
          "create-agents",
          "create-agents-skills",
        ]);
        const logicalRootKey = Setup.skillLogicalRootKey({
          scope: "registered",
          projectId: PROJECT_1,
          checkoutKey: "registered",
          rootFamily: "neutral",
        });
        const physicalRootKey = Setup.skillPhysicalRootKey({
          boundaryIdentity: provedSetup.boundary.identity,
          rootFamily: "neutral",
        });
        assert.deepStrictEqual(setupClaims, [{ logicalRootKey, physicalRootKey, leafKey: null }]);

        // Reserve a pending leaf claim with a DIFFERENT device number (simulating remount) -> logical key still blocks Setup!
        const leafReservation = yield* h.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-leaf-1"),
            targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-remount"),
            kind: "install-copy",
            preconditionDigest: "1".repeat(64),
            plan: { fixture: "leaf" },
            steps: [{ preimage: "pre", postimage: "post", undo: null }],
          },
          {
            projectId: PROJECT_1,
            claims: [
              {
                logicalRootKey,
                physicalRootKey: Setup.skillPhysicalRootKey({
                  boundaryIdentity: {
                    dev: provedSetup.boundary.identity.dev + 999n,
                    ino: provedSetup.boundary.identity.ino,
                  },
                  rootFamily: "neutral",
                }),
                leafKey: "demo-skill",
              },
            ],
            checkLive: Effect.succeed(true),
          },
        );
        assert.strictEqual(leafReservation.kind, "reserved");

        const blockedPreview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(blockedPreview.status, "ready");
        if (blockedPreview.status !== "ready") return;

        const blockedErr = yield* Effect.flip(
          h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: blockedPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-setup-blocked-by-leaf"),
          }),
        );
        assert.strictEqual(blockedErr.reason, "target-conflict");
        assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".agents")));

        // Release the leaf reservation.
        yield* h.journal.finish(leafReservation.operation.opId, "conflict");

        // 2. Cross-project physical alias: a second project pointing at the same repo directory collides on physicalRootKey.
        yield* h.upsertProject(PROJECT_2, h.repo);
        const project2Leaf = yield* h.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-leaf-p2"),
            targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-p2"),
            kind: "install-copy",
            preconditionDigest: "2".repeat(64),
            plan: { fixture: "leaf-p2" },
            steps: [{ preimage: "pre", postimage: "post", undo: null }],
          },
          {
            projectId: PROJECT_2,
            claims: [
              {
                logicalRootKey: Setup.skillLogicalRootKey({
                  scope: "registered",
                  projectId: PROJECT_2,
                  checkoutKey: "registered",
                  rootFamily: "neutral",
                }),
                physicalRootKey,
                leafKey: "other-skill",
              },
            ],
            checkLive: Effect.succeed(true),
          },
        );
        assert.strictEqual(project2Leaf.kind, "reserved");

        const p1Preview = yield* h.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(p1Preview.status, "ready");
        if (p1Preview.status !== "ready") return;
        const physicalErr = yield* Effect.flip(
          h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: p1Preview.reviewId,
            requestId: SkillOperationRequestId.make("req-setup-physical-conflict"),
          }),
        );
        assert.strictEqual(physicalErr.reason, "target-conflict");
        yield* h.journal.finish(project2Leaf.operation.opId, "conflict");

        // 3. Reverse direction: a pending Setup claim blocks a leaf reservation on the same root.
        const stepEntered = Deferred.makeUnsafe<void>();
        const releaseStep = Deferred.makeUnsafe<void>();
        const hBusy = yield* makeSetupHarness({
          initGit: true,
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) =>
              Effect.gen(function* () {
                if (expected[0] === null) {
                  yield* Deferred.succeed(stepEntered, undefined);
                  yield* Deferred.await(releaseStep);
                }
                return yield* base.createSetupParent(proof, expected);
              }),
          }),
        });
        const firstPreview = yield* hBusy.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "registered", projectId: PROJECT_1 },
          includeClaudeAlias: false,
        });
        assert.strictEqual(firstPreview.status, "ready");
        if (firstPreview.status !== "ready") return;

        const envPreview = yield* hBusy.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: { kind: "environment" },
          includeClaudeAlias: false,
        });
        assert.strictEqual(envPreview.status, "ready");
        if (envPreview.status !== "ready") return;

        const firstFiber = yield* Effect.forkChild(
          hBusy.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: firstPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-busy-first"),
          }),
        );
        yield* Deferred.await(stepEntered);

        // While Setup holds the null-leaf claim, a leaf reservation on the same root fails target-conflict.
        const provedBusy = yield* hBusy.target.proveSetup(session, {
          kind: "registered",
          projectId: PROJECT_1,
        });
        const leafWhileSetup = yield* Effect.flip(
          hBusy.journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make("req-leaf-during-setup"),
              targetIdentity: SkillOperationTargetIdentity.make("skill:v1:leaf-during-setup"),
              kind: "install-copy",
              preconditionDigest: "3".repeat(64),
              plan: { fixture: "leaf-during-setup" },
              steps: [{ preimage: "pre", postimage: "post", undo: null }],
            },
            {
              projectId: PROJECT_1,
              claims: [
                {
                  logicalRootKey: Setup.skillLogicalRootKey({
                    scope: "registered",
                    projectId: PROJECT_1,
                    checkoutKey: "registered",
                    rootFamily: "neutral",
                  }),
                  physicalRootKey: Setup.skillPhysicalRootKey({
                    boundaryIdentity: provedBusy.boundary.identity,
                    rootFamily: "neutral",
                  }),
                  leafKey: "blocked-leaf",
                },
              ],
              checkLive: Effect.succeed(true),
            },
          ),
        );
        assert.strictEqual(leafWhileSetup._tag, "SkillOperationJournalRefused");
        if (leafWhileSetup._tag === "SkillOperationJournalRefused") {
          assert.strictEqual(leafWhileSetup.reason, "target-conflict");
        }

        // Concurrent Setup on environment gets busy WITHOUT spending envPreview's review token!
        const busyErr = yield* Effect.flip(
          hBusy.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: envPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-busy-second"),
          }),
        );
        assert.strictEqual(busyErr.reason, "busy");

        yield* Deferred.succeed(releaseStep, undefined);
        const firstRes = yield* Fiber.join(firstFiber);
        assert.strictEqual(firstRes.operation.status, "applied");

        // Reusing the SAME envPreview review token now succeeds!
        const secondRes = yield* hBusy.setup.applySetup({
          session,
          environmentId: ENV_ID,
          reviewId: envPreview.reviewId,
          requestId: SkillOperationRequestId.make("req-busy-second"),
        });
        assert.strictEqual(secondRes.operation.status, "applied");
        assert.isTrue(
          NodeFS.lstatSync(hBusy.path.join(hBusy.home, ".agents", "skills")).isDirectory(),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces authority, write scopes, review expiry (TestClock), and live project checkLive inside reserve",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const h = yield* makeSetupHarness({ initGit: true });
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        // Team Host and peer-link refused on preview.
        for (const [authority, expected] of [
          ["viewer", "team-host"],
          ["trusted-operator", "team-host"],
          ["peer-link", "route-forbidden"],
        ] as const) {
          const refused = yield* h.setup.previewSetup({
            session: { sessionId: SESSION_1, scopes: FULL_SCOPES, authority },
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: false,
          });
          assert.deepStrictEqual(refused, { status: "refused", reason: expected });
        }

        // Read-only session can preview but fails scope-required on apply.
        const readOnlySession = ordinarySession(SESSION_1, READ_ONLY_SCOPES);
        const roPreview = yield* h.setup.previewSetup({
          session: readOnlySession,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(roPreview.status, "ready");
        if (roPreview.status !== "ready") return;
        const scopeErr = yield* Effect.flip(
          h.setup.applySetup({
            session: readOnlySession,
            environmentId: ENV_ID,
            reviewId: roPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-ro-apply"),
          }),
        );
        assert.strictEqual(scopeErr.reason, "scope-required");

        // Expired review fails review-expired via TestClock (no sleep!).
        const fullSession = ordinarySession();
        const expPreview = yield* h.setup.previewSetup({
          session: fullSession,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(expPreview.status, "ready");
        if (expPreview.status !== "ready") return;
        yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS + 1));
        const expErr = yield* Effect.flip(
          h.setup.applySetup({
            session: fullSession,
            environmentId: ENV_ID,
            reviewId: expPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-expired"),
          }),
        );
        assert.strictEqual(expErr.reason, "review-expired");

        // Live project guard inside checkLive refuses stale-grant if project is deleted right before reserve commits.
        const livePreview = yield* h.setup.previewSetup({
          session: fullSession,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(livePreview.status, "ready");
        if (livePreview.status !== "ready") return;
        const staleErr = yield* Effect.flip(
          h.setup.applySetup({
            session: fullSession,
            environmentId: ENV_ID,
            reviewId: livePreview.reviewId,
            requestId: SkillOperationRequestId.make("req-stale-grant"),
            checkLive: Effect.succeed(false),
          }),
        );
        assert.strictEqual(staleErr.reason, "stale-grant");
        assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".agents")));

        // Built-in SQL project checkLive refuses stale-grant when the project row is deleted between seal and reserve.
        let deleteProjectInReserve: (() => Effect.Effect<void, SqlError.SqlError>) | null = null;
        const hDeleted = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.gen(function* () {
                if (deleteProjectInReserve !== null) {
                  const runDelete = deleteProjectInReserve;
                  deleteProjectInReserve = null;
                  yield* runDelete();
                }
                return yield* base.reserve(input, admission);
              }),
          }),
        });
        const delPreview = yield* hDeleted.setup.previewSetup({
          session: fullSession,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(delPreview.status, "ready");
        if (delPreview.status !== "ready") return;
        deleteProjectInReserve = () => hDeleted.upsertProject(PROJECT_1, hDeleted.repo, AT);
        const deletedErr = yield* Effect.flip(
          hDeleted.setup.applySetup({
            session: fullSession,
            environmentId: ENV_ID,
            reviewId: delPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-deleted-in-reserve"),
          }),
        );
        assert.strictEqual(deletedErr.reason, "stale-grant");
        assert.isFalse(NodeFS.existsSync(hDeleted.path.join(hDeleted.repo, ".agents")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles every executor interruption point: before reserve, at COMMIT cut, between effect and marker, at finish, and worker delivery loss",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        // 1. Failure BEFORE reserve: leaves no row, no disk effect, retry answers review-used (R-37/R-46).
        const hBefore = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: () => Effect.fail(sqlFailure("fail before reserve")),
          }),
        });
        const pBefore = yield* hBefore.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(pBefore.status, "ready");
        if (pBefore.status !== "ready") return;
        const reqBefore = SkillOperationRequestId.make("req-cut-before-reserve");
        const beforeExit = yield* Effect.exit(
          hBefore.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: pBefore.reviewId,
            requestId: reqBefore,
          }),
        );
        assert.isTrue(Exit.isFailure(beforeExit));
        const beforeErr = yield* Effect.flip(
          hBefore.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: pBefore.reviewId,
            requestId: reqBefore,
          }),
        );
        assert.strictEqual(beforeErr.reason, "review-used");
        assert.isUndefined(yield* hBefore.journal.findByRequest(SESSION_1, reqBefore));
        assert.isFalse(NodeFS.existsSync(hBefore.path.join(hBefore.repo, ".agents")));

        // 2. Failure AT the COMMIT cut: reserve commits then delivery fails -> settleCommitCut observes unchanged & closes conflict; retry returns existing with 0 worker writes!
        let cutWorkerCreates = 0;
        const hCut = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            reserve: (input, admission) =>
              Effect.andThen(
                base.reserve(input, admission),
                Effect.fail(sqlFailure("delivery cut after COMMIT")),
              ),
          }),
          wrapWorker: (base) => ({
            ...base,
            createSetupParent: (proof, expected) => {
              cutWorkerCreates += 1;
              return base.createSetupParent(proof, expected);
            },
          }),
        });
        const pCut = yield* hCut.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: true,
        });
        assert.strictEqual(pCut.status, "ready");
        if (pCut.status !== "ready") return;
        const reqCut = SkillOperationRequestId.make("req-commit-cut");
        const cutErr = yield* Effect.flip(
          hCut.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: pCut.reviewId,
            requestId: reqCut,
          }),
        );
        assert.isFalse(SkillOperationRefusalReason.literals.includes(cutErr.reason as never));
        assert.strictEqual(cutWorkerCreates, 0);

        const retryCut = yield* hCut.setup.applySetup({
          session,
          environmentId: ENV_ID,
          reviewId: pCut.reviewId,
          requestId: reqCut,
        });
        assert.strictEqual(retryCut.receipt, "existing");
        assert.strictEqual(retryCut.operation.status, "conflict");
        assert.strictEqual(retryCut.operation.finishDetails?.reason, "reserve-cut-unchanged");
        assert.strictEqual(cutWorkerCreates, 0);

        // 3. Failure BETWEEN an effect and its marker (step 0 created .agents, markStepDone fails SQL):
        // leaves pending row with unmarked .agents; fresh startup classifies repair-required!
        const hBetween = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            markStepDone: (opId, ordinal, receipt) =>
              ordinal === 0
                ? Effect.fail(sqlFailure("crash before step 0 marker"))
                : base.markStepDone(opId, ordinal, receipt),
          }),
        });
        const pBetween = yield* hBetween.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(pBetween.status, "ready");
        if (pBetween.status !== "ready") return;
        const reqBetween = SkillOperationRequestId.make("req-between-effect-marker");
        const betweenErr = yield* Effect.flip(
          hBetween.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: pBetween.reviewId,
            requestId: reqBetween,
          }),
        );
        assert.strictEqual(betweenErr.reason, "storage-error");
        assert.isTrue(NodeFS.existsSync(hBetween.path.join(hBetween.repo, ".agents")));
        const pendingBetween = yield* hBetween.journal.findByRequest(SESSION_1, reqBetween);
        assert.strictEqual(pendingBetween?.status, "pending");
        assert.strictEqual(pendingBetween?.steps[0]?.state, "pending");

        // Fresh restart classifies that unmarked effect as repair-required (NEVER continuable/applied!).
        const hBetweenRestart = yield* makeSetupHarness({
          root: hBetween.root,
          home: hBetween.home,
          repo: hBetween.repo,
          baseDir: hBetween.baseDir,
          dbPath: hBetween.dbPath,
          skipStart: true,
        });
        const reportBetween = yield* hBetweenRestart.startup.classifyOnStart();
        assert.strictEqual(reportBetween.readiness, "ready");
        assert.deepStrictEqual(reportBetween.outcomes, [
          { opId: pendingBetween!.opId, status: "repair-required" },
        ]);

        // 4. Failure AT finish (final step 1 created .agents/skills, atomic markStepDone + finish fails):
        // step 0 stays done, step 1 stays pending with unmarked .agents/skills -> startup classifies repair-required!
        const hFinish = yield* makeSetupHarness({
          initGit: true,
          wrapJournal: (base) => ({
            ...base,
            finish: (opId, status, details) =>
              status === "applied"
                ? Effect.fail(sqlFailure("crash at final finish"))
                : base.finish(opId, status, details),
          }),
        });
        const pFinish = yield* hFinish.setup.previewSetup({
          session,
          environmentId: ENV_ID,
          destination: registered,
          includeClaudeAlias: false,
        });
        assert.strictEqual(pFinish.status, "ready");
        if (pFinish.status !== "ready") return;
        const reqFinish = SkillOperationRequestId.make("req-at-finish");
        const finishErr = yield* Effect.flip(
          hFinish.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: pFinish.reviewId,
            requestId: reqFinish,
          }),
        );
        assert.strictEqual(finishErr.reason, "storage-error");
        assert.isTrue(NodeFS.existsSync(hFinish.path.join(hFinish.repo, ".agents", "skills")));
        const pendingFinish = yield* hFinish.journal.findByRequest(SESSION_1, reqFinish);
        assert.strictEqual(pendingFinish?.status, "pending");
        assert.strictEqual(pendingFinish?.steps[0]?.state, "done");
        assert.strictEqual(pendingFinish?.steps[1]?.state, "pending");

        const hFinishRestart = yield* makeSetupHarness({
          root: hFinish.root,
          home: hFinish.home,
          repo: hFinish.repo,
          baseDir: hFinish.baseDir,
          dbPath: hFinish.dbPath,
          skipStart: true,
        });
        const reportFinish = yield* hFinishRestart.startup.classifyOnStart();
        assert.deepStrictEqual(reportFinish.outcomes, [
          { opId: pendingFinish!.opId, status: "repair-required" },
        ]);

        // 5. Worker caller rules: worker-lost (unchanged -> conflict, mutated -> repair-required),
        // result-undeliverable (unchanged -> conflict), message-too-large (not sent -> conflict), never resending!
        for (const [scenarioName, workerReason, mutateBeforeFail, expectedStatus] of [
          ["worker-lost-unchanged", "worker-lost", false, "conflict"],
          ["worker-lost-mutated", "worker-lost", true, "repair-required"],
          ["result-undeliverable-unchanged", "result-undeliverable", false, "conflict"],
          ["result-undeliverable-mutated", "result-undeliverable", true, "repair-required"],
          ["message-too-large", "message-too-large", false, "conflict"],
        ] as const) {
          let createCalls = 0;
          const hWorkerErr = yield* makeSetupHarness({
            initGit: true,
            wrapWorker: (base) => ({
              ...base,
              createSetupParent: (proof, expected) =>
                Effect.gen(function* () {
                  createCalls += 1;
                  if (mutateBeforeFail) {
                    yield* base.createSetupParent(proof, expected);
                  }
                  return yield* new Worker.SkillMutationWorkerError({ reason: workerReason });
                }),
            }),
          });
          const preview = yield* hWorkerErr.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: false,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          const result = yield* hWorkerErr.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make(`req-${scenarioName}`),
          });
          assert.strictEqual(createCalls, 1, `${scenarioName} must never resend`);
          assert.strictEqual(result.operation.status, expectedStatus, scenarioName);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "start-up inspector classifies every Forward Setup prefix, unmarked effect, receipt drift, leftover slot, and unsupported native host",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        type ForwardPrefixCase = {
          readonly name: string;
          readonly doneSteps: number;
          readonly tamper?: (repo: string, opId: SkillOperationId) => void;
          readonly platformOverride?: NodeJS.Platform;
          readonly expectedStatus: "conflict" | "partial" | "applied" | "repair-required";
        };

        const cases: ReadonlyArray<ForwardPrefixCase> = [
          { name: "prefix-0-clean", doneSteps: 0, expectedStatus: "conflict" },
          {
            name: "prefix-0-unmarked-agents",
            doneSteps: 0,
            tamper: (repo) => NodeFS.mkdirSync(`${repo}/.agents`),
            expectedStatus: "repair-required",
          },
          { name: "prefix-1-clean", doneSteps: 1, expectedStatus: "partial" },
          {
            name: "prefix-1-unmarked-skills",
            doneSteps: 1,
            tamper: (repo) => NodeFS.mkdirSync(`${repo}/.agents/skills`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-1-replaced-agents-inode",
            doneSteps: 1,
            tamper: (repo) => {
              NodeFS.rmdirSync(`${repo}/.agents`);
              NodeFS.mkdirSync(`${repo}/.agents`);
            },
            expectedStatus: "repair-required",
          },
          { name: "prefix-2-clean", doneSteps: 2, expectedStatus: "partial" },
          { name: "prefix-3-clean", doneSteps: 3, expectedStatus: "partial" },
          {
            name: "prefix-3-unmarked-alias",
            doneSteps: 3,
            tamper: (repo) => NodeFS.symlinkSync("../.agents/skills", `${repo}/.claude/skills`),
            expectedStatus: "repair-required",
          },
          { name: "prefix-4-all-done-pending", doneSteps: 4, expectedStatus: "applied" },
          {
            name: "prefix-2-with-leftover-slot",
            doneSteps: 2,
            tamper: (repo, opId) => NodeFS.mkdirSync(`${repo}/.t3-skill-stage-${opId}`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-1-claude-replaced-by-symlink",
            doneSteps: 1,
            tamper: (repo) => NodeFS.symlinkSync(`${repo}/.agents`, `${repo}/.claude`),
            expectedStatus: "repair-required",
          },
          {
            name: "prefix-0-unsupported-host",
            doneSteps: 0,
            platformOverride: "win32",
            expectedStatus: "repair-required",
          },
        ];

        for (const testCase of cases) {
          // Run a real Setup up to `doneSteps` and fail `finish` so the row remains pending in SQLite
          // (simulating crash before finish).
          const reqId = SkillOperationRequestId.make(`req-start-${testCase.name}`);
          const hCrash = yield* makeSetupHarness({
            initGit: true,
            wrapJournal: (base) => ({
              ...base,
              finish: () => Effect.fail(sqlFailure("crash before finish")),
            }),
            wrapWorker: (base) => {
              let completed = 0;
              const gate = <A, E>(run: Effect.Effect<A, E>) => {
                if (completed >= testCase.doneSteps) {
                  return Effect.fail(
                    new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                  );
                }
                completed += 1;
                return run;
              };
              return {
                ...base,
                createSetupParent: (proof, expected) =>
                  gate(base.createSetupParent(proof, expected)),
                createSetupClaudeParent: (proof, expected) =>
                  gate(base.createSetupClaudeParent(proof, expected)),
                createSetupClaudeAlias: (proof, expected, claudeParent) =>
                  gate(base.createSetupClaudeAlias(proof, expected, claudeParent)),
              };
            },
          });

          const freshPreview = yield* hCrash.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          });
          assert.strictEqual(freshPreview.status, "ready", testCase.name);
          if (freshPreview.status !== "ready") return;

          const crashExit = yield* Effect.exit(
            hCrash.setup.applySetup({
              session,
              environmentId: ENV_ID,
              reviewId: freshPreview.reviewId,
              requestId: reqId,
            }),
          );
          assert.isTrue(Exit.isFailure(crashExit), testCase.name);
          const pendingOp = yield* hCrash.journal.findByRequest(SESSION_1, reqId);
          assert.isDefined(pendingOp, testCase.name);
          assert.strictEqual(pendingOp?.status, "pending", testCase.name);
          const doneCount = pendingOp?.steps.filter((step) => step.state === "done").length;
          // For doneSteps === 4, finish failed inside the atomic final transaction so step 3 rolled back;
          // commit step 3's marker alone to exercise the "all 4 steps done, still pending" prefix.
          if (testCase.doneSteps === 4) {
            const aliasStat = NodeFS.lstatSync(hCrash.path.join(hCrash.repo, ".claude", "skills"), {
              bigint: true,
            });
            const step2Receipt = pendingOp!.steps[2]!.receipt;
            assert.strictEqual(step2Receipt?.kind, "setup");
            if (step2Receipt?.kind === "setup") {
              yield* hCrash.journal.markStepDone(pendingOp!.opId, 3, {
                version: 1,
                kind: "setup",
                parents: step2Receipt.parents,
                alias: {
                  identity: { dev: aliasStat.dev.toString(), ino: aliasStat.ino.toString() },
                  targetDigest: sha256Digest(Setup.SKILL_SETUP_CLAUDE_ALIAS_TARGET),
                },
              });
            }
          } else {
            assert.strictEqual(doneCount, testCase.doneSteps, testCase.name);
          }

          testCase.tamper?.(hCrash.repo, pendingOp!.opId);

          const hRestart = yield* makeSetupHarness({
            root: hCrash.root,
            home: hCrash.home,
            repo: hCrash.repo,
            baseDir: hCrash.baseDir,
            dbPath: hCrash.dbPath,
            ...(testCase.platformOverride !== undefined
              ? { platformOverride: testCase.platformOverride }
              : {}),
            skipStart: true,
          });
          const report = yield* hRestart.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", testCase.name);
          assert.deepStrictEqual(
            report.outcomes,
            [{ opId: pendingOp!.opId, status: testCase.expectedStatus }],
            testCase.name,
          );

          // For prefix-1-clean (settled partial), prove Undo Setup cleans up ONLY .agents!
          if (testCase.name === "prefix-1-clean") {
            const partialUndo = yield* hRestart.setup.previewUndoSetup({
              session,
              environmentId: ENV_ID,
              opId: pendingOp!.opId,
            });
            assert.strictEqual(partialUndo.status, "ready");
            if (partialUndo.status === "ready") {
              assert.deepStrictEqual(partialUndo.steps, ["remove-agents"]);
              const undone = yield* hRestart.setup.applyUndoSetup({
                session,
                environmentId: ENV_ID,
                reviewId: partialUndo.reviewId,
                requestId: SkillOperationRequestId.make("req-undo-partial-prefix-1"),
              });
              assert.strictEqual(undone.operation.status, "applied");
              assert.isFalse(NodeFS.existsSync(hRestart.path.join(hRestart.repo, ".agents")));
            }
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "start-up inspector classifies every Undo Setup prefix including full marked Undo recording undoneByOpId atomically",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        type UndoPrefixCase = {
          readonly name: string;
          readonly doneSteps: number;
          readonly tamper?: (repo: string) => void;
          readonly expectedStatus: "conflict" | "partial" | "applied" | "repair-required";
        };

        const cases: ReadonlyArray<UndoPrefixCase> = [
          { name: "undo-prefix-0-clean", doneSteps: 0, expectedStatus: "conflict" },
          {
            name: "undo-prefix-0-unmarked-unlink",
            doneSteps: 0,
            tamper: (repo) => NodeFS.unlinkSync(`${repo}/.claude/skills`),
            expectedStatus: "repair-required",
          },
          { name: "undo-prefix-1-clean", doneSteps: 1, expectedStatus: "partial" },
          {
            name: "undo-prefix-1-unmarked-rmdir-claude",
            doneSteps: 1,
            tamper: (repo) => NodeFS.rmdirSync(`${repo}/.claude`),
            expectedStatus: "repair-required",
          },
          { name: "undo-prefix-2-clean", doneSteps: 2, expectedStatus: "partial" },
          { name: "undo-prefix-3-clean", doneSteps: 3, expectedStatus: "partial" },
          { name: "undo-prefix-4-all-done-pending", doneSteps: 4, expectedStatus: "applied" },
        ];

        for (const testCase of cases) {
          const h = yield* makeSetupHarness({ initGit: true });
          const fwdPreview = yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          });
          assert.strictEqual(fwdPreview.status, "ready", testCase.name);
          if (fwdPreview.status !== "ready") return;
          const fwdApplied = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: fwdPreview.reviewId,
            requestId: SkillOperationRequestId.make(`req-fwd-${testCase.name}`),
          });
          assert.strictEqual(fwdApplied.operation.status, "applied", testCase.name);

          // Run Undo Setup up to doneSteps and leave pending in DB.
          const hUndoCrash = yield* makeSetupHarness({
            root: h.root,
            home: h.home,
            repo: h.repo,
            baseDir: h.baseDir,
            dbPath: h.dbPath,
            wrapJournal: (base) => ({
              ...base,
              finish: () => Effect.fail(sqlFailure("crash before undo finish")),
            }),
            wrapWorker: (base) => {
              let completed = 0;
              const gate = <A, E>(run: Effect.Effect<A, E>) => {
                if (completed >= testCase.doneSteps) {
                  return Effect.fail(
                    new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                  );
                }
                completed += 1;
                return run;
              };
              return {
                ...base,
                removeSetupClaudeAlias: (proof, claudeParent, expected) =>
                  gate(base.removeSetupClaudeAlias(proof, claudeParent, expected)),
                removeSetupDirectory: (proof, target, expected) =>
                  gate(base.removeSetupDirectory(proof, target, expected)),
              };
            },
          });

          const undoPreview = yield* hUndoCrash.setup.previewUndoSetup({
            session,
            environmentId: ENV_ID,
            opId: fwdApplied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready", testCase.name);
          if (undoPreview.status !== "ready") return;

          const undoReqId = SkillOperationRequestId.make(`req-undo-${testCase.name}`);
          const exit = yield* Effect.exit(
            hUndoCrash.setup.applyUndoSetup({
              session,
              environmentId: ENV_ID,
              reviewId: undoPreview.reviewId,
              requestId: undoReqId,
            }),
          );
          assert.isTrue(Exit.isFailure(exit), testCase.name);
          const pendingUndo = yield* hUndoCrash.journal.findByRequest(SESSION_1, undoReqId);
          assert.strictEqual(pendingUndo?.status, "pending", testCase.name);

          if (testCase.doneSteps === 4) {
            // Mark final step 3 done without calling finish (simulating crash between step 3 marker and finish).
            yield* h.journal.markStepDone(pendingUndo!.opId, 3, { version: 1, kind: "absent" });
          }

          testCase.tamper?.(h.repo);

          const hRestart = yield* makeSetupHarness({
            root: h.root,
            home: h.home,
            repo: h.repo,
            baseDir: h.baseDir,
            dbPath: h.dbPath,
            skipStart: true,
          });
          const report = yield* hRestart.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", testCase.name);
          assert.deepStrictEqual(
            report.outcomes,
            [{ opId: pendingUndo!.opId, status: testCase.expectedStatus }],
            testCase.name,
          );

          const originalAfter = yield* hRestart.journal.findById(fwdApplied.operation.opId, {
            includePaths: true,
          });
          assert.strictEqual(
            originalAfter?.undoneByOpId,
            testCase.expectedStatus === "applied" ? pendingUndo!.opId : null,
            testCase.name,
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Undo Setup refuses used directories, staged/committed alias, changed parents, and removed ownership, and closes partial on late used-dir race",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const session = ordinarySession();
        const registered = { kind: "registered", projectId: PROJECT_1 } as const;

        const runFreshFullSetup = () =>
          Effect.gen(function* () {
            const h = yield* makeSetupHarness({ initGit: true });
            const preview = yield* h.setup.previewSetup({
              session,
              environmentId: ENV_ID,
              destination: registered,
              includeClaudeAlias: true,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") {
              return yield* Effect.die("expected ready");
            }
            const applied = yield* h.setup.applySetup({
              session,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make("req-setup-for-undo-cases"),
            });
            assert.strictEqual(applied.operation.status, "applied");
            return { h, opId: applied.operation.opId };
          });

        // 1. Used .agents/skills refuses directory-not-empty before reservation, preserving contents.
        {
          const { h, opId } = yield* runFreshFullSetup();
          const skillFile = h.path.join(h.repo, ".agents", "skills", "my-skill.md");
          NodeFS.writeFileSync(skillFile, "important");
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "directory-not-empty" },
          );
          assert.strictEqual(NodeFS.readFileSync(skillFile, "utf8"), "important");
        }

        // 2. Used .agents (sibling file besides skills) refuses directory-not-empty.
        {
          const { h, opId } = yield* runFreshFullSetup();
          const extra = h.path.join(h.repo, ".agents", "notes.txt");
          NodeFS.writeFileSync(extra, "keep");
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "directory-not-empty" },
          );
          assert.strictEqual(NodeFS.readFileSync(extra, "utf8"), "keep");
        }

        // 3. Used .claude (e.g. settings.json besides skills) refuses directory-not-empty.
        {
          const { h, opId } = yield* runFreshFullSetup();
          const settings = h.path.join(h.repo, ".claude", "settings.json");
          NodeFS.writeFileSync(settings, "{}");
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "directory-not-empty" },
          );
          assert.strictEqual(NodeFS.readFileSync(settings, "utf8"), "{}");
        }

        // 4. Staged and committed .claude/skills refuses alias-tracked-in-git.
        {
          const { h, opId } = yield* runFreshFullSetup();
          git(h.repo, "add", "--", ".claude/skills");
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "alias-tracked-in-git" },
          );
          git(h.repo, "commit", "-qm", "Commit alias");
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "alias-tracked-in-git" },
          );
          assert.strictEqual(
            NodeFS.readlinkSync(h.path.join(h.repo, ".claude", "skills")),
            "../.agents/skills",
          );
        }

        // 5. Changed pre-existing parent (.agents pre-existed, Setup created .agents/skills, then .agents was replaced) refuses parent-changed.
        {
          const h = yield* makeSetupHarness({ initGit: true });
          NodeFS.mkdirSync(h.path.join(h.repo, ".agents"));
          const preview = yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: false,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, ["create-agents-skills"]);
          const applied = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-preexisting-agents"),
          });
          assert.strictEqual(applied.operation.status, "applied");

          // Replace pre-existing .agents with a new directory inode while keeping .agents/skills's inode moved into it.
          const oldAgents = h.path.join(h.repo, ".agents-old");
          NodeFS.renameSync(h.path.join(h.repo, ".agents"), oldAgents);
          NodeFS.mkdirSync(h.path.join(h.repo, ".agents"));
          NodeFS.renameSync(
            h.path.join(oldAgents, "skills"),
            h.path.join(h.repo, ".agents", "skills"),
          );
          NodeFS.rmdirSync(oldAgents);

          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({
              session,
              environmentId: ENV_ID,
              opId: applied.operation.opId,
            }),
            { status: "refused", reason: "parent-changed" },
          );
        }

        // 6. Removed ownership (owned .claude/skills deleted or replaced by a different symlink) refuses ownership-removed.
        {
          const { h, opId } = yield* runFreshFullSetup();
          NodeFS.unlinkSync(h.path.join(h.repo, ".claude", "skills"));
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "ownership-removed" },
          );
          NodeFS.symlinkSync("../.agents/skills", h.path.join(h.repo, ".claude", "skills"));
          assert.deepStrictEqual(
            yield* h.setup.previewUndoSetup({ session, environmentId: ENV_ID, opId }),
            { status: "refused", reason: "ownership-removed" },
          );
        }

        // 7. Late used-dir race during Undo execution: file appears inside .agents/skills after .claude/skills & .claude are removed ->
        // preserves file, settles Undo as partial, leaves original.undoneByOpId null.
        {
          let injectFile = false;
          let repoDir = "";
          const h = yield* makeSetupHarness({
            initGit: true,
            wrapWorker: (base) => ({
              ...base,
              removeSetupDirectory: (proof, target, expected) => {
                if (injectFile && target === "agents-skills") {
                  NodeFS.writeFileSync(`${repoDir}/.agents/skills/raced.txt`, "keep-raced");
                }
                return base.removeSetupDirectory(proof, target, expected);
              },
            }),
          });
          repoDir = h.repo;
          const preview = yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          const applied = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-setup-late-race"),
          });
          const undoPreview = yield* h.setup.previewUndoSetup({
            session,
            environmentId: ENV_ID,
            opId: applied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready");
          if (undoPreview.status !== "ready") return;

          injectFile = true;
          const undoResult = yield* h.setup.applyUndoSetup({
            session,
            environmentId: ENV_ID,
            reviewId: undoPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-undo-late-race"),
          });
          assert.strictEqual(undoResult.operation.status, "partial");
          assert.strictEqual(
            undoResult.operation.steps.filter((step) => step.state === "done").length,
            2,
          );
          assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".claude")));
          assert.strictEqual(
            NodeFS.readFileSync(h.path.join(h.repo, ".agents", "skills", "raced.txt"), "utf8"),
            "keep-raced",
          );
          const originalAfter = yield* h.journal.findById(applied.operation.opId, {
            includePaths: true,
          });
          assert.isNull(originalAfter?.undoneByOpId);
        }

        // 8. When .agents/skills already existed with skills inside it, Setup creates only .claude + .claude/skills,
        // and Undo removes only .claude/skills + .claude while preserving the populated .agents/skills.
        {
          const h = yield* makeSetupHarness({ initGit: true });
          const skillsDir = h.path.join(h.repo, ".agents", "skills");
          NodeFS.mkdirSync(skillsDir, { recursive: true });
          NodeFS.writeFileSync(h.path.join(skillsDir, "existing.md"), "existing-skill");

          const preview = yield* h.setup.previewSetup({
            session,
            environmentId: ENV_ID,
            destination: registered,
            includeClaudeAlias: true,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, ["create-claude", "create-claude-skills"]);

          const applied = yield* h.setup.applySetup({
            session,
            environmentId: ENV_ID,
            reviewId: preview.reviewId,
            requestId: SkillOperationRequestId.make("req-claude-only-setup"),
          });
          assert.strictEqual(applied.operation.status, "applied");

          const undoPreview = yield* h.setup.previewUndoSetup({
            session,
            environmentId: ENV_ID,
            opId: applied.operation.opId,
          });
          assert.strictEqual(undoPreview.status, "ready");
          if (undoPreview.status !== "ready") return;
          assert.deepStrictEqual(undoPreview.steps, ["remove-claude-skills", "remove-claude"]);

          const undone = yield* h.setup.applyUndoSetup({
            session,
            environmentId: ENV_ID,
            reviewId: undoPreview.reviewId,
            requestId: SkillOperationRequestId.make("req-claude-only-undo"),
          });
          assert.strictEqual(undone.operation.status, "applied");
          assert.isFalse(NodeFS.existsSync(h.path.join(h.repo, ".claude")));
          assert.strictEqual(
            NodeFS.readFileSync(h.path.join(skillsDir, "existing.md"), "utf8"),
            "existing-skill",
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
