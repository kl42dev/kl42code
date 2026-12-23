// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local Git fixture setup.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous fixture setup and directory mutation for race/crash tests.
import * as NodeFS from "node:fs";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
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
import { SkillOperationRequestId } from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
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
import * as SetupRecovery from "./skillSetupRecovery.ts";
import { summarizeSkillTreeImage } from "./skillTreeObservation.ts";

export const TEST_ENVIRONMENT_ID = EnvironmentId.make("env-setup-test");
export const PRIMARY_PROJECT_ID = ProjectId.make("project-setup-1");
export const SECONDARY_PROJECT_ID = ProjectId.make("project-setup-2");
export const PRIMARY_THREAD_ID = ThreadId.make("thread-setup-1");
export const PRIMARY_SESSION_ID = AuthSessionId.make("session-setup-1");
export const SECONDARY_SESSION_ID = AuthSessionId.make("session-setup-2");
export const FIXTURE_TIMESTAMP = "2026-12-02T10:00:00.000Z";

export const FULL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
] as const;

export const READ_ONLY_SCOPES = [AuthOrchestrationReadScope, AuthFilesystemReadScope] as const;

export function ordinarySession(
  sessionId = PRIMARY_SESSION_ID,
  scopes: ReadonlyArray<(typeof FULL_SCOPES)[number]> = FULL_SCOPES,
): Target.SkillMutationSession {
  return {
    sessionId,
    scopes,
    authority: "ordinary",
  };
}

export const isSupportedPosixHost = Effect.all([
  HostProcess.Platform,
  HostProcess.Architecture,
]).pipe(
  Effect.map(([platform, architecture]) =>
    WorkerMain.isSupportedWorkerHost(platform, architecture),
  ),
);

export function runFixtureGit(cwd: string, ...args: string[]): string {
  // oxlint-disable-next-line t3code/no-raw-git-process -- Test fixture helper for skill repository setup outside T3 runtime.
  return NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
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
}

function initFixtureGitRepository(repositoryPath: string): void {
  NodeFS.mkdirSync(repositoryPath, { recursive: true });
  runFixtureGit(repositoryPath, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(`${repositoryPath}/README.md`, "setup fixture\n");
  runFixtureGit(repositoryPath, "add", "README.md");
  runFixtureGit(repositoryPath, "commit", "-qm", "Initial commit");
}

export function makeSqlFailure(message = "injected sql failure"): SqlError.SqlError {
  return new SqlError.SqlError({
    reason: new SqlError.UnknownError({ cause: new Error(message) }),
  });
}

type TreeError = Effect.Error<ReturnType<Tree.SkillMutationTree["Service"]["createSetupParent"]>>;

function mapTreeErrorToWorkerError(error: TreeError): Worker.SkillMutationWorkerError {
  return new Worker.SkillMutationWorkerError(
    error.cause !== undefined
      ? { reason: error.reason, cause: error.cause }
      : { reason: error.reason },
  );
}

export type SetupHarnessOptions = {
  readonly dbPath?: string;
  readonly readerWorker?: boolean;
  readonly root?: string;
  readonly home?: string;
  readonly repository?: string;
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

export const makeSetupHarness = Effect.fn("skillSetup.testHarness")(function* (
  options: SetupHarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root =
    options.root ??
    (yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-setup-" })));
  const home = options.home ?? path.join(root, "home");
  const repository = options.repository ?? path.join(root, "repo");
  const baseDir = options.baseDir ?? path.join(root, "t3");
  const dbPath = options.dbPath ?? path.join(root, "statev2.sqlite");

  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.mkdirSync(repository, { recursive: true });
  if (options.initGit) {
    initFixtureGitRepository(repository);
  }

  const sqlLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      if (options.readerWorker) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("PRAGMA journal_mode = WAL");
      }
      yield* runMigrations();
    }),
  ).pipe(
    Layer.provideMerge(
      NodeSqliteClient.layer({ filename: dbPath, readerWorker: options.readerWorker ?? false }),
    ),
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
              run: Effect.fn("skillSetup.fixture.inspectGit")(function* (input) {
                options.inspectGit?.(input);
                return yield* vcs.run(input);
              }),
              runGit: Effect.fn("skillSetup.fixture.inspectGit")(function* (input) {
                options.inspectGit?.({ ...input, command: "git" });
                return yield* vcs.runGit(input);
              }),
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

      const unsupported = () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
      const service: Worker.SkillMutationWorker["Service"] = {
        createParkParent: unsupported,
        moveParkTree: unsupported,
        observeParkParent: unsupported,
        observeParkEndpoints: unsupported,
        prepareCopy: unsupported,
        publishCopy: (proof, expected, operationId, plan) =>
          "source" in plan
            ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }))
            : ensureHost(tree.publishCopy(proof, expected, operationId, plan)),
        captureTree: unsupported,
        publishArchive: () =>
          Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
        placeLink: unsupported,
        replaceLink: unsupported,
        removeLink: unsupported,
        observeLink: unsupported,
        verifyArchive: () =>
          Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
        observe: (...args) =>
          Effect.map(ensureHost(tree.observe(...args)), (result) =>
            result.kind === "tree" ? summarizeSkillTreeImage(result) : result,
          ),
        observeEntries: (...args) => ensureHost(tree.observe(...args)),
        quarantine: (proof, expected, operationId) =>
          Effect.map(
            ensureHost(tree.quarantine(proof, expected, operationId)),
            summarizeSkillTreeImage,
          ),
        restore: (proof, expected, operationId, quarantined) =>
          Effect.map(
            ensureHost(tree.restore(proof, expected, operationId, quarantined)),
            summarizeSkillTreeImage,
          ),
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
            case "createParkParent":
            case "moveParkTree":
            case "observeParkParent":
            case "observeParkEndpoints":
            case "placeLink":
            case "replaceLink":
            case "removeLink":
            case "observeLink":
              return unsupported();
            case "prepareCopy":
              return service.prepareCopy(validJob.input);
            case "publishCopy":
              return service.publishCopy(
                validJob.proof as never,
                validJob.expected,
                validJob.operationId,
                validJob.plan,
              );
            case "captureTree":
              return service.captureTree(validJob.proof as never, validJob.destination, {
                ...(validJob.expected === undefined ? {} : { expected: validJob.expected }),
                ...(validJob.maxArchiveBytes === undefined
                  ? {}
                  : { maxArchiveBytes: validJob.maxArchiveBytes }),
              });
            case "publishArchive":
              return service.publishArchive(
                validJob.proof as never,
                validJob.expected,
                validJob.operationId,
                validJob.archive,
              );
            case "verifyArchive":
              return service.verifyArchive(validJob.archive);
            case "observe":
              return service.observe(validJob.proof as never, validJob.slot as never);
            case "observeEntries":
              return service.observeEntries(validJob.proof as never, validJob.slot as never);
            case "quarantine":
              return service.quarantine(
                validJob.proof as never,
                validJob.expected,
                validJob.operationId,
              );
            case "restore":
              return service.restore(
                validJob.proof as never,
                validJob.expected,
                validJob.operationId,
                validJob.quarantined,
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

  const baseDependencies = Layer.mergeAll(
    sqlLayer,
    ServerConfig.layerTest(root, baseDir),
    Layer.succeed(HostProcess.HomeDirectory, home),
    ...(options.platformOverride
      ? [Layer.succeed(HostProcess.Platform, options.platformOverride)]
      : []),
    PlatformNodeCrypto.layer,
    vcsLayer,
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(baseDependencies));
  const journalLayer = (
    options.wrapJournal
      ? Layer.effect(
          Journal.SkillOperationJournal,
          Effect.map(Journal.SkillOperationJournal, options.wrapJournal),
        ).pipe(Layer.provide(Journal.layer))
      : Journal.layer
  ).pipe(Layer.provide(baseDependencies));

  const coreLayer = Layer.mergeAll(
    baseDependencies,
    projectStoreLayer,
    projectionStoreLayer,
    taskFolderStoreLayer,
    journalLayer,
    Reviews.layer,
    workerLayer.pipe(Layer.provide(baseDependencies)),
    Target.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          baseDependencies,
          projectStoreLayer,
          projectionStoreLayer,
          taskFolderStoreLayer,
        ),
      ),
    ),
  );

  const configLayer = Layer.effect(
    Startup.SkillOperationExecutorConfig,
    Effect.map(SetupRecovery.makeSetupStartupObserver, (setupObserver) => ({
      startupInspectors: { setup: setupObserver },
    })),
  ).pipe(Layer.provide(coreLayer));

  const startupLayer = Startup.layer.pipe(Layer.provide(Layer.mergeAll(coreLayer, configLayer)));
  const executorLayer = Executor.layer.pipe(
    Layer.provide(Layer.mergeAll(coreLayer, configLayer, startupLayer)),
  );
  const setupLayer = Setup.layer.pipe(Layer.provide(Layer.mergeAll(coreLayer, executorLayer)));

  const fullLayer = Layer.mergeAll(coreLayer, startupLayer, executorLayer, setupLayer);
  const context = yield* Layer.build(fullLayer);

  const sql = yield* Effect.provide(SqlClient.SqlClient, context);
  const journal = yield* Effect.provide(Journal.SkillOperationJournal, context);
  const reviews = yield* Effect.provide(Reviews.SkillOperationReviews, context);
  const worker = yield* Effect.provide(Worker.SkillMutationWorker, context);
  const target = yield* Effect.provide(Target.SkillMutationTarget, context);
  const startup = yield* Effect.provide(Startup.SkillOperationStartup, context);
  const executor = yield* Effect.provide(Executor.SkillOperationExecutor, context);
  const setup = yield* Effect.provide(Setup.SkillSetup, context);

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
        ${FIXTURE_TIMESTAMP},
        ${FIXTURE_TIMESTAMP},
        ${deletedAt}
      )
    `.pipe(Effect.asVoid);

  if (options.root === undefined) {
    yield* upsertProject(PRIMARY_PROJECT_ID, repository);
  }

  if (!options.skipStart) {
    const startReport = yield* startup.classifyOnStart();
    assert.strictEqual(startReport.readiness, "ready");
  }

  return {
    root,
    home,
    repository,
    baseDir,
    dbPath,
    path,
    fs,
    sql,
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

export type SetupHarness = Effect.Success<ReturnType<typeof makeSetupHarness>>;

export const applyFreshSetup = Effect.fn("skillSetup.applyFreshSetup")(function* (
  fixture: SetupHarness,
  options: {
    readonly session?: Target.SkillMutationSession;
    readonly destination?: Target.SkillMutationDestination;
    readonly includeClaudeAlias: boolean;
    readonly requestId: string;
  },
) {
  const session = options.session ?? ordinarySession();
  const destination =
    options.destination ?? ({ kind: "registered", projectId: PRIMARY_PROJECT_ID } as const);
  const preview = yield* fixture.setup.previewSetup({
    session,
    environmentId: TEST_ENVIRONMENT_ID,
    destination,
    includeClaudeAlias: options.includeClaudeAlias,
  });
  assert.strictEqual(preview.status, "ready");
  if (preview.status !== "ready") {
    return yield* Effect.die(`expected ready preview, got ${preview.status}`);
  }
  const applied = yield* fixture.setup.applySetup({
    session,
    environmentId: TEST_ENVIRONMENT_ID,
    reviewId: preview.reviewId,
    requestId: SkillOperationRequestId.make(options.requestId),
  });
  assert.strictEqual(applied.operation.status, "applied");
  return { preview, applied };
});
