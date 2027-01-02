// @effect-diagnostics nodeBuiltinImport:off -- Real Git and filesystem verification for Copy install fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  type LibraryContentDigest,
} from "@t3tools/contracts/library";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationReviewId,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as Materializer from "../library/LibraryMaterializer.ts";
import * as PackageLibrary from "../library/PackageLibrary.ts";
import { SKILL_MATERIALIZATION_LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import * as SkillInventory from "../provider/SkillInventory.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as SkillMutationSource from "./SkillMutationSource.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import { decodeOperationEnvelope } from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import { SkillPlacementId, SkillPlacementStore } from "./SkillPlacementStore.ts";
import { SkillPlacements } from "./SkillPlacements.ts";
import { verifyCopyProvenance, type CopyProvenanceFileInput } from "./skillCopyProvenance.ts";
import { decodeCopyPersistedPlan, makeCopyStartupObserver } from "./skillCopyRecovery.ts";
import { decodeLinkPlan, previewLink } from "./skillLink.ts";
import { syncLinkRules } from "./skillLinkRules.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import { openSkillTreeNative } from "./skillTreeNative.ts";

const ENV_ID = EnvironmentId.make("env-c3-test");
const PROJECT_1 = ProjectId.make("project-c3-1");
const PROJECT_2 = ProjectId.make("project-c3-2");
const THREAD_1 = ThreadId.make("thread-c3-1");
const AT = "2026-12-01T12:00:00.000Z";
const SESSION: Target.SkillMutationSession = {
  sessionId: AuthSessionId.make("session-c3"),
  scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
  authority: "ordinary",
};

const runGit = (cwd: string, ...args: string[]): string =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.filemode=true",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    {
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
    },
  ).trim();

const initGitRepo = (dir: string) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  runGit(dir, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(`${dir}/README.md`, "# fixture\n");
  runGit(dir, "add", "README.md");
  runGit(dir, "commit", "-qm", "Initial commit");
};

const readTreeFilesForProvenance = (rootDir: string): ReadonlyArray<CopyProvenanceFileInput> => {
  const collected: Array<CopyProvenanceFileInput> = [];
  const walk = (currentDir: string, prefix: string) => {
    for (const entry of NodeFS.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = `${currentDir}/${entry.name}`;
      const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        const stat = NodeFS.lstatSync(fullPath);
        collected.push({
          path: relativePath,
          bytes: NodeFS.readFileSync(fullPath),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
  };
  walk(rootDir, "");
  return collected;
};

interface PackageSpec {
  readonly packageId: string;
  readonly componentId: string;
  readonly skillMd: string;
  readonly supportFiles?: ReadonlyArray<{
    readonly path: string;
    readonly bytes: Uint8Array | string;
    readonly executable?: boolean;
  }>;
}

const createFixture = Effect.fn("SkillPlacementsTest.createFixture")(function* (options?: {
  readonly wrapWorker?: (
    real: Worker.SkillMutationWorker["Service"],
  ) => Worker.SkillMutationWorker["Service"];
  readonly wrapStore?: (real: SkillPlacementStore["Service"]) => SkillPlacementStore["Service"];
  readonly wrapExcludes?: (
    real: Excludes.GitSkillExcludes["Service"],
  ) => Excludes.GitSkillExcludes["Service"];
  readonly wrapJournal?: (
    real: Journal.SkillOperationJournal["Service"],
    sql: SqlClient.SqlClient,
  ) => Journal.SkillOperationJournal["Service"];
  readonly wrapLibrary?: (
    real: PackageLibrary.PackageLibrary["Service"],
  ) => PackageLibrary.PackageLibrary["Service"];
  readonly workerConfig?: {
    readonly launch?: () => Worker.SkillMutationWorkerLaunchSpec;
    readonly onEvent?: (event: Worker.SkillMutationWorkerEvent) => void;
  };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-c3-placements-" }),
  );
  const home = path.join(root, "home");
  const baseDir = path.join(root, "t3");
  const repo = path.join(root, "repo");
  const dbPath = path.join(root, "statev2.sqlite");

  yield* fs.makeDirectory(path.join(home, ".agents", "skills"), { recursive: true });
  yield* fs.makeDirectory(baseDir, { recursive: true });
  initGitRepo(repo);
  yield* fs.makeDirectory(path.join(repo, ".agents", "skills"), { recursive: true });

  const rows: {
    projects: Map<ProjectId, ProjectStore.ProjectRow>;
    threads: Map<ThreadId, OrchestrationV2AppThread>;
  } = {
    projects: new Map<ProjectId, ProjectStore.ProjectRow>([
      [
        PROJECT_1,
        {
          projectId: PROJECT_1,
          title: "Project One",
          hasCustomTitle: false,
          workspaceRoot: repo,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [],
          faviconPath: null,
          projectIcon: null,
          pinnedAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastSnoozeWakeAt: null,
          archivedAt: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          createdAt: AT,
          updatedAt: AT,
          deletedAt: null,
        },
      ],
    ]),
    threads: new Map(),
  };

  const upsertProjectRowInSql = Effect.fn("SkillPlacementsTest.upsertProjectRowInSql")(function* (
    sql: SqlClient.SqlClient,
    project: ProjectStore.ProjectRow,
  ) {
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        ${project.projectId}, ${project.title}, ${project.workspaceRoot}, '[]', ${AT}, ${AT},
        ${project.deletedAt}
      )
      ON CONFLICT(project_id) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        deleted_at = excluded.deleted_at
    `;
  });

  const buildRuntimeLayer = (layerOptions?: {
    readonly wrapWorker?: typeof options extends undefined
      ? never
      : NonNullable<typeof options>["wrapWorker"];
    readonly wrapStore?: typeof options extends undefined
      ? never
      : NonNullable<typeof options>["wrapStore"];
    readonly wrapExcludes?: typeof options extends undefined
      ? never
      : NonNullable<typeof options>["wrapExcludes"];
    readonly wrapJournal?: typeof options extends undefined
      ? never
      : NonNullable<typeof options>["wrapJournal"];
    readonly wrapLibrary?: typeof options extends undefined
      ? never
      : NonNullable<typeof options>["wrapLibrary"];
    readonly withMaterializer?: boolean;
    readonly wrapExecutor?: (
      executor: Executor.SkillOperationExecutor["Service"],
    ) => Executor.SkillOperationExecutor["Service"];
    readonly baseDirOverride?: string;
    readonly loadNative?: typeof openSkillTreeNative;
    readonly workerConfig?: {
      readonly launch?: () => Worker.SkillMutationWorkerLaunchSpec;
      readonly onEvent?: (event: Worker.SkillMutationWorkerEvent) => void;
    };
  }) => {
    const sqlite = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
        yield* runMigrations();
        for (const project of rows.projects.values()) {
          yield* upsertProjectRowInSql(sql, project);
        }
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })));

    const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) => Effect.succeed(Option.fromNullishOr(rows.projects.get(id))),
    });
    const projectionStoreLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) => Effect.succeed(rows.threads.get(id) ?? null),
    });
    const taskFolderStoreLayer = Layer.mock(TaskFolderStore)({
      findContaining: () => Effect.succeed(null),
    });

    const baseWorkerLayer = Worker.layer.pipe(
      Layer.provide(
        Layer.succeed(Worker.SkillMutationWorkerConfig, layerOptions?.workerConfig ?? {}),
      ),
    );
    const workerLayer = layerOptions?.wrapWorker
      ? Layer.effect(
          Worker.SkillMutationWorker,
          Effect.map(Worker.SkillMutationWorker, layerOptions.wrapWorker),
        ).pipe(Layer.provide(baseWorkerLayer))
      : baseWorkerLayer;

    const placementStoreLayer = layerOptions?.wrapStore
      ? Layer.effect(
          SkillPlacementStore,
          Effect.map(SkillPlacementStore, layerOptions.wrapStore),
        ).pipe(Layer.provide(SkillPlacementStore.layer))
      : SkillPlacementStore.layer;

    const excludesLayer = layerOptions?.wrapExcludes
      ? Layer.effect(
          Excludes.GitSkillExcludes,
          Effect.map(Excludes.GitSkillExcludes, layerOptions.wrapExcludes),
        ).pipe(Layer.provide(Excludes.layer))
      : Excludes.layer;

    const baseJournalLayer =
      layerOptions?.loadNative !== undefined
        ? Journal.layer.pipe(
            Layer.provideMerge(Layer.succeed(Journal.LoadSkillTreeNative, layerOptions.loadNative)),
          )
        : Journal.layer;

    const journalLayer = layerOptions?.wrapJournal
      ? Layer.effect(
          Journal.SkillOperationJournal,
          Effect.gen(function* () {
            const real = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            return layerOptions.wrapJournal!(real, sql);
          }),
        ).pipe(Layer.provide(baseJournalLayer))
      : baseJournalLayer;

    const libraryLayer = layerOptions?.wrapLibrary
      ? Layer.effect(
          PackageLibrary.PackageLibrary,
          Effect.map(PackageLibrary.PackageLibrary, layerOptions.wrapLibrary),
        ).pipe(Layer.provide(PackageLibrary.layer))
      : PackageLibrary.layer;

    const core = Layer.mergeAll(
      journalLayer,
      Reviews.layer,
      workerLayer,
      Target.layer,
      excludesLayer,
      placementStoreLayer,
      libraryLayer,
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          sqlite,
          ServerConfig.layerTest(repo, layerOptions?.baseDirOverride ?? baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          VcsProcess.layer,
          projectStoreLayer,
          projectionStoreLayer,
          taskFolderStoreLayer,
        ),
      ),
    );

    const startupConfig = Layer.effect(
      Startup.SkillOperationExecutorConfig,
      Effect.map(makeCopyStartupObserver, (copyObserver) => ({
        startupInspectors: {
          "install-copy": copyObserver,
          update: copyObserver,
          "remove-copy": copyObserver,
        },
      })),
    );

    const runtimeCore = Executor.layer.pipe(
      Layer.provideMerge(Startup.layer),
      Layer.provide(startupConfig),
      Layer.provideMerge(core),
    );

    const executor = layerOptions?.wrapExecutor;
    const runtime = executor
      ? Layer.effect(
          Executor.SkillOperationExecutor,
          Effect.map(Executor.SkillOperationExecutor, executor),
        ).pipe(Layer.provideMerge(runtimeCore))
      : runtimeCore;
    return SkillPlacements.layer.pipe(
      Layer.provideMerge(layerOptions?.withMaterializer ? Materializer.layer : Layer.empty),
      Layer.provideMerge(runtime),
    );
  };

  const buildSourceRuntimeLayer = (
    wrapJournal?: (
      real: Journal.SkillOperationJournal["Service"],
    ) => Journal.SkillOperationJournal["Service"],
  ) => {
    const sqlite = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
        yield* runMigrations();
        for (const project of rows.projects.values()) {
          yield* upsertProjectRowInSql(sql, project);
        }
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })));

    const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) => Effect.succeed(Option.fromNullishOr(rows.projects.get(id))),
    });
    const projectionStoreLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) => Effect.succeed(rows.threads.get(id) ?? null),
    });
    const taskFolderStoreLayer = Layer.mock(TaskFolderStore)({
      findContaining: () => Effect.succeed(null),
    });

    const core = Layer.mergeAll(
      wrapJournal
        ? Layer.effect(
            Journal.SkillOperationJournal,
            Effect.map(Journal.SkillOperationJournal, wrapJournal),
          ).pipe(Layer.provide(Journal.layer))
        : Journal.layer,
      Reviews.layer,
      Worker.layer.pipe(Layer.provide(Layer.succeed(Worker.SkillMutationWorkerConfig, {}))),
      Target.layer,
      Excludes.layer,
      SkillPlacementStore.layer,
      PackageLibrary.layer,
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          sqlite,
          ServerConfig.layerTest(repo, baseDir),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { HOME: home }),
          VcsProcess.layer,
          projectStoreLayer,
          projectionStoreLayer,
          taskFolderStoreLayer,
        ),
      ),
    );

    const startupConfig = Layer.effect(
      Startup.SkillOperationExecutorConfig,
      Effect.map(makeCopyStartupObserver, (copyObserver) => ({
        startupInspectors: {
          "install-copy": copyObserver,
          update: copyObserver,
          "remove-copy": copyObserver,
        },
      })),
    );

    const runtimeCore = Executor.layer.pipe(
      Layer.provideMerge(Startup.layer),
      Layer.provide(startupConfig),
      Layer.provideMerge(core),
    );
    const inventoryLayer = SkillInventory.layer.pipe(Layer.provide(ActivePrompts.layerEmpty));
    return SkillPlacements.layer.pipe(
      Layer.provideMerge(SkillMutationSource.layer),
      Layer.provideMerge(inventoryLayer),
      Layer.provideMerge(runtimeCore),
    );
  };

  const importPackage = Effect.fn("SkillPlacementsTest.importPackage")(function* (
    library: PackageLibrary.PackageLibrary["Service"],
    spec: PackageSpec,
  ) {
    const srcDir = yield* fs.makeTempDirectoryScoped({ prefix: `pkg-${spec.packageId}-` });
    const skillDir = path.join(srcDir, "skills", spec.componentId);
    yield* fs.makeDirectory(skillDir, { recursive: true });
    yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), spec.skillMd);
    const components: Array<{
      readonly id: string;
      readonly kind: string;
      readonly path: string;
      readonly dependsOn?: ReadonlyArray<string>;
    }> = [
      {
        id: spec.componentId,
        kind: "skill",
        path: `skills/${spec.componentId}`,
      },
    ];
    for (const file of spec.supportFiles ?? []) {
      const targetPath = path.join(skillDir, file.path);
      yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
      if (typeof file.bytes === "string") {
        yield* fs.writeFileString(targetPath, file.bytes);
      } else {
        yield* fs.writeFile(targetPath, file.bytes);
      }
      if (file.executable) {
        yield* fs.chmod(targetPath, 0o755);
      }
    }
    yield* fs.writeFileString(
      path.join(srcDir, "t3-package.json"),
      JSON.stringify({
        schemaVersion: 1,
        packageId: spec.packageId,
        version: "1.0.0",
        components,
      }),
    );
    const imported = yield* library.importDirectory({ sourcePath: srcDir });
    return {
      packageId: imported.revision.packageId as LibraryPackageId,
      revisionId: imported.revision.revisionId as LibraryRevisionId,
      componentId: spec.componentId as LibraryComponentId,
    };
  });

  const makeThread = (
    worktreePath: string | null,
    projectId: ProjectId = PROJECT_1,
    id: ThreadId = THREAD_1,
  ): OrchestrationV2AppThread =>
    ({
      id,
      projectId,
      worktreePath,
      deletedAt: null,
    }) as unknown as OrchestrationV2AppThread;

  return {
    fs,
    path,
    root,
    home,
    baseDir,
    repo,
    dbPath,
    rows,
    upsertProjectRowInSql,
    buildRuntimeLayer,
    buildSourceRuntimeLayer,
    importPackage,
    makeThread,
    defaultLayer: buildRuntimeLayer(options),
  };
});

const isPosixHost = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  return isSupportedWorkerHost(platform, architecture);
});

const withNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("SkillPlacements Link facade", () => {
  it.live("installs, updates, unlinks, relinks, forgets and undoes Link through the service", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fx = yield* createFixture();
        yield* Effect.gen(function* () {
          const placements = yield* SkillPlacements;
          const library = yield* PackageLibrary.PackageLibrary;
          const store = yield* SkillPlacementStore;
          yield* (yield* Executor.SkillOperationExecutor).classifyOnStart();
          const context = { session: SESSION, environmentId: ENV_ID };
          const destination = { kind: "registered", projectId: PROJECT_1 } as const;
          const leaf = "demo";
          const entry = fx.path.join(fx.repo, ".agents", "skills", leaf);
          const first = yield* fx.importPackage(library, {
            packageId: "link-facade",
            componentId: leaf,
            skillMd: "---\nname: demo\ndescription: First\n---\n",
          });
          const second = yield* fx.importPackage(library, {
            packageId: "link-facade",
            componentId: leaf,
            skillMd: "---\nname: demo\ndescription: Second\n---\n",
          });
          const literals = new Set<string>();
          yield* Effect.addFinalizer(() =>
            Effect.forEach(literals, (literal) => fx.fs.chmod(literal, 0o700), {
              discard: true,
            }).pipe(Effect.orDie),
          );
          const run = Effect.fn("test.applyLinkPlacement")(function* (
            action: Parameters<typeof previewLink>[1]["action"],
            request: string = action.kind,
          ) {
            const preview = yield* placements.previewLink({ ...context, action });
            if (preview.status !== "ready") return assert.fail(preview.reason);
            const { operation } = yield* placements.applyLink({
              ...context,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make(request),
            });
            assert.strictEqual(operation.status, "applied");
            return operation;
          });
          const installed = yield* run({ kind: "install-link", source: first, destination, leaf });
          const { placementId, plannedLiteral } = Option.getOrThrow(
            Option.flatMap(decodeOperationEnvelope(installed.planJson), ({ plan }) =>
              decodeLinkPlan(plan),
            ),
          );
          literals.add(plannedLiteral);
          assert.strictEqual(yield* fx.fs.readLink(entry), plannedLiteral);
          yield* run({ kind: "update", mode: "link", placementId, source: second });
          const updatedLiteral = yield* fx.fs.readLink(entry);
          literals.add(updatedLiteral);
          assert.notStrictEqual(updatedLiteral, plannedLiteral);
          yield* run({ kind: "unlink", placementId });
          assert.isFalse(yield* fx.fs.exists(entry));
          yield* run({ kind: "relink", placementId });
          assert.strictEqual(yield* fx.fs.readLink(entry), updatedLiteral);
          const occupied = yield* placements.previewLink({
            ...context,
            action: { kind: "forget", placementId },
          });
          assert.strictEqual(occupied.status, "refused");
          yield* run({ kind: "unlink", placementId }, "unlink-again");
          const forgotten = yield* run({ kind: "forget", placementId });
          assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
          const undo = yield* placements.previewLinkUndo({ ...context, opId: forgotten.opId });
          if (undo.status !== "ready") return assert.fail(undo.reason);
          const restored = yield* placements.applyLinkUndo({
            ...context,
            reviewId: undo.reviewId,
            requestId: SkillOperationRequestId.make("undo-forget"),
          });
          assert.strictEqual(restored.operation.status, "applied");
          assert.strictEqual(restored.operation.undoOfOpId, forgotten.opId);
          const row = Option.getOrThrow(yield* store.findPlacementById(placementId));
          assert.strictEqual(row.placement.intent, "unlinked");
          assert.strictEqual(row.placement.revisionId, second.revisionId);
          assert.isFalse(yield* fx.fs.exists(entry));
        }).pipe(Effect.provide(fx.buildRuntimeLayer({ withMaterializer: true })));
      }),
    ),
  );

  it.live.each(["available", "busy"] as const)(
    "cleans stale Link rules after Copy Install and Update when %s",
    (permit) =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const store = yield* SkillPlacementStore;
            const excludes = yield* Excludes.GitSkillExcludes;
            const targets = yield* Target.SkillMutationTarget;
            yield* (yield* Executor.SkillOperationExecutor).classifyOnStart();
            const context = { session: SESSION, environmentId: ENV_ID };
            const destination = { kind: "registered", projectId: PROJECT_1 } as const;
            const leaf = "demo";
            const proved = yield* targets.proveDestination(SESSION, destination, leaf);
            const repo = { target: proved, environmentId: ENV_ID };
            const stageStaleRule = excludes.sync({
              ...repo,
              rules: { managedLinkLeaves: [leaf], slotsInUse: true },
              verifyPaths: [],
            });
            const importVersion = (description: string) =>
              fx.importPackage(library, {
                packageId: "copy-rule-cleanup",
                componentId: leaf,
                skillMd: `---\nname: demo\ndescription: ${description}\n---\n`,
              });
            const ref = yield* importVersion("First");
            const updateRef = yield* importVersion("Second");
            const assertRule = Effect.fn("test.assertStaleRule")(function* (present: boolean) {
              const rules = yield* excludes.inspect(repo);
              if (rules.status !== "ok") return assert.fail("Expected an owned exclude file");
              assert.deepStrictEqual(rules.managedLeaves, present ? [leaf] : []);
            });
            assert.strictEqual((yield* stageStaleRule).status, "effective");
            yield* assertRule(true);
            const install = yield* placements.previewCopyInstall({
              ...context,
              destination,
              leaf,
              ref,
            });
            if (install.status !== "ready") return assert.fail(install.reason);
            const installed = yield* placements.applyCopyInstall({
              ...context,
              reviewId: install.reviewId,
              requestId: SkillOperationRequestId.make("copy-install"),
            });
            assert.strictEqual(installed.operation.status, "applied");
            yield* assertRule(permit === "busy");
            const { placement } = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(installed.operation.opId),
            );
            assert.strictEqual((yield* stageStaleRule).status, "effective");
            yield* assertRule(true);
            const update = yield* placements.previewCopyUpdate({
              ...context,
              placementId: placement.placementId,
              ref: updateRef,
            });
            if (update.status !== "ready") return assert.fail(update.reason);
            const updated = yield* placements.applyCopyUpdate({
              ...context,
              reviewId: update.reviewId,
              requestId: SkillOperationRequestId.make("copy-update"),
            });
            assert.strictEqual(updated.operation.status, "applied");
            yield* assertRule(permit === "busy");
          }).pipe(
            Effect.provide(
              fx.buildRuntimeLayer(
                permit === "available"
                  ? undefined
                  : {
                      wrapExecutor: (executor) => ({
                        ...executor,
                        withMaintenancePermit: (effect) =>
                          executor
                            .withMaintenancePermit(executor.withMaintenancePermit(effect))
                            .pipe(
                              Effect.map((outcome) =>
                                outcome.kind === "acquired" ? outcome.value : outcome,
                              ),
                            ),
                      }),
                    },
              ),
            ),
          );
        }),
      ),
  );

  it.live("returns link-unavailable for Link methods when LibraryMaterializer is absent", () =>
    withNode(
      Effect.gen(function* () {
        const fx = yield* createFixture();
        yield* Effect.gen(function* () {
          const placements = yield* SkillPlacements;
          const context = { session: SESSION, environmentId: ENV_ID };
          const source = {
            packageId: LibraryPackageId.make("missing-materializer"),
            revisionId: LibraryRevisionId.make("sha256:" + "a".repeat(64)),
            componentId: LibraryComponentId.make("demo"),
          };
          const reviewId = SkillOperationReviewId.make("0".repeat(32));
          const opId = SkillOperationId.make("0".repeat(32));
          const requestId = SkillOperationRequestId.make("missing-materializer");

          assert.deepStrictEqual(
            yield* placements.previewLink({
              ...context,
              action: {
                kind: "install-link",
                source,
                destination: { kind: "environment" },
                leaf: "demo",
              },
            }),
            { status: "refused", reason: "link-unavailable" },
          );
          assert.deepStrictEqual(yield* placements.previewLinkUndo({ ...context, opId }), {
            status: "refused",
            reason: "link-unavailable",
          });
          assert.strictEqual(
            (yield* Effect.flip(placements.applyLink({ ...context, reviewId, requestId }))).reason,
            "link-unavailable",
          );
          assert.strictEqual(
            (yield* Effect.flip(placements.applyLinkUndo({ ...context, reviewId, requestId })))
              .reason,
            "link-unavailable",
          );
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }),
    ),
  );
});

describe("SkillPlacements (C3 Copy install)", () => {
  it.live("reports Copy Install and Update Git effects for dropped and retained Link rules", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fx = yield* createFixture();
        yield* Effect.gen(function* () {
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const library = yield* PackageLibrary.PackageLibrary;
          const sql = yield* SqlClient.SqlClient;
          const targets = yield* Target.SkillMutationTarget;
          const excludes = yield* Excludes.GitSkillExcludes;
          const worker = yield* Worker.SkillMutationWorker;
          const executor = yield* Executor.SkillOperationExecutor;
          yield* executor.classifyOnStart();
          const ref = yield* fx.importPackage(library, {
            packageId: "linked-rule",
            componentId: "review",
            skillMd: "---\nname: review\ndescription: Version 1\n---\nOne\n",
          });
          const newRef = yield* fx.importPackage(library, {
            packageId: "linked-rule",
            componentId: "review",
            skillMd: "---\nname: review\ndescription: Version 2\n---\nTwo\n",
          });
          const destination = { kind: "registered", projectId: PROJECT_1 } as const;

          for (const [linkLeaf, copyLeaf, intent, expected] of [
            ["last", "last", "unlinked", "stageable-copy"],
            ["shared", "shared", "active", "none"],
            ["Case-Variant", "case-variant", "active", "none"],
          ] as const) {
            const proved = yield* targets.proveDestination(SESSION, destination, linkLeaf);
            const id = (linkLeaf === "last" ? "a" : linkLeaf === "shared" ? "b" : "c").repeat(32);
            const linkKey = linkLeaf.toLowerCase();
            yield* sql`
              INSERT INTO skill_placements (placement_id, scope_kind, project_id, root_kind, leaf,
                leaf_key, mode, package_id, revision_id, component_id, intent,
                materialized_tree_digest, row_version, created_at, updated_at)
              VALUES (${id}, 'project', ${PROJECT_2}, '.agents/skills', ${linkLeaf}, ${linkKey}, 'link',
                ${ref.packageId}, ${ref.revisionId}, ${ref.componentId}, ${intent}, ${ref.revisionId}, 1, 0, 0)
            `;
            yield* sql`
              INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind,
                checkout_locator_json, owned_root_id, leaf, leaf_key, literal_target, revision_id, observed_state)
              VALUES (${id}, 'other', 'neutral', ${JSON.stringify(proved.checkoutWitness)}, 'other',
                ${linkLeaf}, ${linkKey}, '/materialized', ${ref.revisionId}, 'missing')
            `;
            const initial = yield* excludes.sync({
              target: proved,
              environmentId: ENV_ID,
              rules: { managedLinkLeaves: [linkLeaf], slotsInUse: true },
              verifyPaths: [],
            });
            assert.strictEqual(initial.status, "effective");
            assert.deepStrictEqual(
              yield* syncLinkRules({ sql, excludes, worker }, proved, ENV_ID, { drop: linkLeaf }),
              { kept: intent === "active" },
            );
            const install = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination,
              leaf: copyLeaf,
              ref,
            });
            if (install.status !== "ready") throw new Error(`Install refused: ${install.reason}`);
            const applied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: install.reviewId,
              requestId: SkillOperationRequestId.make(`rule-copy-${copyLeaf}`),
            });
            assert.strictEqual(applied.operation.status, "applied");
            const row = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(applied.operation.opId),
            );
            const update = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: row.placement.placementId,
              ref: newRef,
            });
            if (update.status !== "ready") throw new Error("Update refused");
            assert.deepStrictEqual(
              [install.wirePreview.targets[0]?.gitEffect, update.wirePreview.targets[0]?.gitEffect],
              [expected, expected],
              copyLeaf,
            );
          }
        }).pipe(Effect.provide(fx.defaultLayer));
      }),
    ),
  );

  it.live(
    "installs verified editable Copies across environment, registered Git, subdirectory git:none, and worktree checkouts with atomic placement storage, FK retention, and real Git clone lineage",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const expectedMask = Number.parseInt(
            NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], { encoding: "utf8" }).trim(),
            8,
          );

          // Add a registered subdirectory (git:none) and a T3-marked linked worktree.
          const subDir = fx.path.join(fx.repo, "packages", "sub");
          yield* fx.fs.makeDirectory(fx.path.join(subDir, ".agents", "skills"), {
            recursive: true,
          });
          const subProjectId = ProjectId.make("project-sub");
          fx.rows.projects.set(subProjectId, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: subProjectId,
            title: "Subdirectory Project",
            workspaceRoot: subDir,
          });

          const wtPath = fx.path.join(fx.root, "wt-1");
          runGit(fx.repo, "worktree", "add", "-q", "-b", "wt-copy-branch", wtPath);
          const wtGitDir = runGit(wtPath, "rev-parse", "--path-format=absolute", "--git-dir");
          NodeFS.writeFileSync(fx.path.join(wtGitDir, T3_WORKTREE_MARKER), "t3\n");
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents", "skills"), {
            recursive: true,
          });
          fx.rows.threads.set(THREAD_1, fx.makeThread(wtPath, PROJECT_1));

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-kit",
              componentId: "review",
              skillMd: [
                "---",
                "name: review",
                'description: "Review helper 🚀"',
                "metadata:",
                '  author: "maintainer"',
                "---",
                "# Review\nBody text.\n",
              ].join("\n"),
              supportFiles: [
                { path: "scripts/run.sh", bytes: "#!/bin/sh\necho hi\n", executable: true },
                { path: "notes/guide.md", bytes: "Support guide\n", executable: false },
              ],
            });
            const nonFlatRef = yield* fx.importPackage(library, {
              packageId: "ws-nonflat",
              componentId: "custom",
              skillMd: "---\nname: custom\ndescription: Custom\nmetadata:\n  count: 7\n---\nBody\n",
            });

            // Registered Git repo: first install packs ensure-git-exclude + publish-copy.
            const regPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Review-Tool",
              ref,
              spaceHint: "team:core",
            });
            assert.strictEqual(regPreview.status, "ready");
            if (regPreview.status !== "ready") return;
            assert.deepStrictEqual(regPreview.steps, ["ensure-git-exclude", "publish-copy"]);
            assert.strictEqual(regPreview.gitEffect.kind, "write-exclude-block");
            assert.strictEqual(regPreview.provenance.kind, "frontmatter");
            const reviewed = regPreview.wirePreview;
            assert.strictEqual(reviewed.reviewId, regPreview.reviewId);
            assert.strictEqual(reviewed.expiresAt, regPreview.expiresAt);
            assert.deepStrictEqual(reviewed.action, { kind: "install-copy" });
            assert.deepStrictEqual(reviewed.undo, { available: true });
            assert.deepStrictEqual(reviewed.readiness, []);
            const target = reviewed.targets[0]!;
            assert.strictEqual(
              target.path,
              fx.path.join(fx.repo, ".agents", "skills", "Review-Tool"),
            );
            assert.strictEqual(target.gitEffect, "stageable-copy");
            assert.deepStrictEqual(target.before, { entryKind: "absent", treeFingerprint: null });
            assert.strictEqual(
              target.after.treeFingerprint,
              regPreview.provenance.descriptorDigest,
            );
            assert.strictEqual(target.after.revisionId, ref.revisionId);
            assert.deepInclude(target.after.files!, {
              relativePath: "scripts/run.sh",
              bytes: Buffer.byteLength("#!/bin/sh\necho hi\n"),
              executable: true,
            });

            const regApplied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: regPreview.reviewId,
              requestId: SkillOperationRequestId.make("req-reg-copy"),
            });
            assert.strictEqual(regApplied.receipt, "reserved");
            assert.strictEqual(regApplied.operation.status, "applied");
            assert.strictEqual(regApplied.operation.steps[0]?.receipt?.kind, "git-exclude");
            assert.strictEqual(regApplied.operation.steps[1]?.receipt?.kind, "tree");

            const storedReg = yield* store.findPlacementByLastOperationId(
              regApplied.operation.opId,
            );
            assert.isTrue(Option.isSome(storedReg));
            if (Option.isSome(storedReg)) {
              assert.strictEqual(storedReg.value.placement.mode, "copy");
              assert.strictEqual(storedReg.value.placement.leaf, "Review-Tool");
              assert.strictEqual(storedReg.value.placement.leafKey, "review-tool");
              assert.strictEqual(storedReg.value.placement.checkoutKey, "registered");
              assert.isNotNull(storedReg.value.placement.installedFingerprint);
              assert.isNotNull(storedReg.value.realizations[0]?.treeFingerprint);
              assert.notStrictEqual(
                storedReg.value.placement.installedFingerprint,
                storedReg.value.realizations[0]?.treeFingerprint,
              );
            }

            // Check checkout umask modes and executable bits on disk.
            const installedDir = fx.path.join(fx.repo, ".agents", "skills", "Review-Tool");
            assert.strictEqual(
              target.after.files?.find((file) => file.relativePath === "SKILL.md")?.bytes,
              NodeFS.statSync(fx.path.join(installedDir, "SKILL.md")).size,
            );
            const scriptMode =
              NodeFS.lstatSync(fx.path.join(installedDir, "scripts", "run.sh")).mode & 0o777;
            const docMode =
              NodeFS.lstatSync(fx.path.join(installedDir, "notes", "guide.md")).mode & 0o777;
            assert.strictEqual(scriptMode, 0o777 & ~expectedMask);
            assert.strictEqual(docMode, 0o666 & ~expectedMask);

            // Real Git: Copy and support files are staged by `git add -A`, while reserved slots stay ignored.
            const dummyStage = fx.path.join(
              fx.repo,
              ".t3-skill-stage-11111111111111111111111111111111",
            );
            const dummyQuarantine = fx.path.join(
              fx.repo,
              ".t3-skill-quarantine-22222222222222222222222222222222",
            );
            const dummySwap = fx.path.join(
              fx.repo,
              ".agents",
              "skills",
              ".t3-skill-swap-33333333333333333333333333333333",
            );
            NodeFS.mkdirSync(dummyStage, { recursive: true });
            NodeFS.writeFileSync(fx.path.join(dummyStage, "SKILL.md"), "slot\n");
            NodeFS.mkdirSync(dummyQuarantine, { recursive: true });
            NodeFS.writeFileSync(fx.path.join(dummyQuarantine, "SKILL.md"), "slot\n");
            NodeFS.writeFileSync(dummySwap, "swap\n");

            runGit(fx.repo, "add", "-A");
            const staged = runGit(fx.repo, "diff", "--cached", "--name-only")
              .split("\n")
              .toSorted();
            assert.deepStrictEqual(staged, [
              ".agents/skills/Review-Tool/SKILL.md",
              ".agents/skills/Review-Tool/notes/guide.md",
              ".agents/skills/Review-Tool/scripts/run.sh",
            ]);
            runGit(fx.repo, "commit", "-qm", "Commit installed Copy");
            NodeFS.rmSync(dummyStage, { recursive: true, force: true });
            NodeFS.rmSync(dummyQuarantine, { recursive: true, force: true });
            NodeFS.rmSync(dummySwap, { force: true });

            // Real git clone: committed bytes and executable modes verify provenance as match-candidate-only.
            const installedVerified = verifyCopyProvenance(
              readTreeFilesForProvenance(installedDir),
            );
            assert.strictEqual(installedVerified.kind, "verified");
            const cloneDir = fx.path.join(fx.root, "cloned-repo");
            runGit(fx.root, "clone", "-q", fx.repo, cloneDir);
            const clonedSkillDir = fx.path.join(cloneDir, ".agents", "skills", "Review-Tool");
            const clonedVerified = verifyCopyProvenance(readTreeFilesForProvenance(clonedSkillDir));
            assert.strictEqual(clonedVerified.kind, "verified");
            if (clonedVerified.kind === "verified") {
              assert.strictEqual(clonedVerified.authority, "match-candidate-only");
              assert.strictEqual(
                clonedVerified.portableDigest,
                regPreview.provenance.portableDigest,
              );
              assert.strictEqual(clonedVerified.provenance.spaceHint, "team:core");
            }
            const clonedSkillMdPath = fx.path.join(clonedSkillDir, "SKILL.md");
            const clonedSkillMdOrig = NodeFS.readFileSync(clonedSkillMdPath, "utf8");
            NodeFS.writeFileSync(clonedSkillMdPath, clonedSkillMdOrig.replaceAll("\n", "\r\n"));
            assert.strictEqual(
              verifyCopyProvenance(readTreeFilesForProvenance(clonedSkillDir)).kind,
              "mismatch",
            );
            NodeFS.writeFileSync(clonedSkillMdPath, clonedSkillMdOrig);
            NodeFS.chmodSync(fx.path.join(clonedSkillDir, "scripts", "run.sh"), 0o644);
            assert.strictEqual(
              verifyCopyProvenance(readTreeFilesForProvenance(clonedSkillDir)).kind,
              "mismatch",
            );

            // Table-driven Preview/Apply matrix across 1-step db-only, environment, subdirectory, and worktree scopes.
            const isLinux = (yield* HostProcess.Platform) === "linux";
            if (isLinux) {
              NodeFS.chmodSync(subDir, 0o2775);
              NodeFS.chmodSync(fx.path.join(subDir, ".agents"), 0o2775);
              NodeFS.chmodSync(fx.path.join(subDir, ".agents", "skills"), 0o2775);
            }
            const excludeBeforeMatrix = NodeFS.readFileSync(
              fx.path.join(fx.repo, ".git", "info", "exclude"),
            );
            const installMatrix = [
              {
                destination: { kind: "registered" as const, projectId: PROJECT_1 },
                leaf: "Custom-DbOnly",
                ref: nonFlatRef,
                requestId: "req-reg-dbonly",
                gitEffectKind: "exclude-block-present" as const,
                provenanceKind: "db-only" as const,
                expectNullDigest: true,
              },
              {
                destination: { kind: "environment" as const },
                leaf: "Env-Review",
                ref,
                requestId: "req-env-copy",
                gitEffectKind: "none" as const,
                gitNoneReason: "environment" as const,
                provenanceKind: "frontmatter" as const,
                expectNullDigest: false,
              },
              {
                destination: { kind: "registered" as const, projectId: subProjectId },
                leaf: "Sub-Review",
                ref,
                requestId: "req-sub-copy",
                gitEffectKind: "none" as const,
                gitNoneReason: "no-repository" as const,
                provenanceKind: "frontmatter" as const,
                expectNullDigest: false,
              },
              {
                destination: {
                  kind: "checkout" as const,
                  projectId: PROJECT_1,
                  threadId: THREAD_1,
                },
                leaf: "Wt-Review",
                ref,
                requestId: "req-wt-copy",
                gitEffectKind: "exclude-block-present" as const,
                provenanceKind: "frontmatter" as const,
                expectNullDigest: false,
              },
            ] as const;

            for (const row of installMatrix) {
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: row.destination,
                leaf: row.leaf,
                ref: row.ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;
              assert.deepStrictEqual(preview.steps, ["publish-copy"]);
              assert.strictEqual(preview.gitEffect.kind, row.gitEffectKind);
              if (preview.gitEffect.kind === "none" && "gitNoneReason" in row) {
                assert.strictEqual(preview.gitEffect.reason, row.gitNoneReason);
              }
              assert.strictEqual(preview.provenance.kind, row.provenanceKind);
              if (row.expectNullDigest) {
                assert.isNull(preview.provenance.portableDigest);
              }
              const applied = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: SkillOperationRequestId.make(row.requestId),
              });
              assert.strictEqual(applied.operation.status, "applied");
            }

            if (isLinux) {
              const subInstalled = fx.path.join(subDir, ".agents", "skills", "Sub-Review");
              assert.strictEqual(
                NodeFS.lstatSync(subInstalled).mode & 0o2777,
                0o2000 | (0o777 & ~expectedMask),
              );
              assert.strictEqual(
                NodeFS.lstatSync(fx.path.join(subInstalled, "scripts")).mode & 0o2777,
                0o2000 | (0o777 & ~expectedMask),
              );
            }
            assert.strictEqual(
              Buffer.compare(
                NodeFS.readFileSync(fx.path.join(fx.repo, ".git", "info", "exclude")),
                excludeBeforeMatrix,
              ),
              0,
            );

            // FK retention: deleting the operation keeps placement & realization with lastOperationId = null.
            yield* sql`DELETE FROM skill_operations WHERE op_id = ${regApplied.operation.opId}`;
            if (Option.isSome(storedReg)) {
              const afterEviction = yield* store.findPlacementById(
                storedReg.value.placement.placementId,
              );
              assert.isTrue(Option.isSome(afterEviction));
              if (Option.isSome(afterEviction)) {
                assert.isNull(afterEviction.value.placement.lastOperationId);
                assert.strictEqual(afterEviction.value.realizations.length, 1);
              }
            }
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "installs Copies via a checkout destination whose thread has no worktree on both 2-step and 1-step plans (R-68)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const threadNoWt = ThreadId.make("thread-c3-no-wt");
          fx.rows.threads.set(threadNoWt, fx.makeThread(null, PROJECT_1, threadNoWt));

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-no-wt",
              componentId: "no-wt",
              skillMd: "---\nname: no-wt\ndescription: Thread without worktree\n---\nBody\n",
            });
            const destination = {
              kind: "checkout" as const,
              projectId: PROJECT_1,
              threadId: threadNoWt,
            };

            const firstPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination,
              leaf: "NoWt-TwoStep",
              ref,
            });
            assert.strictEqual(firstPreview.status, "ready");
            if (firstPreview.status !== "ready") return;
            assert.deepStrictEqual(firstPreview.steps, ["ensure-git-exclude", "publish-copy"]);
            const firstApplied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: firstPreview.reviewId,
              requestId: SkillOperationRequestId.make("req-nowt-2step"),
            });
            assert.strictEqual(firstApplied.operation.status, "applied");

            const secondPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination,
              leaf: "NoWt-OneStep",
              ref,
            });
            assert.strictEqual(secondPreview.status, "ready");
            if (secondPreview.status !== "ready") return;
            assert.deepStrictEqual(secondPreview.steps, ["publish-copy"]);
            const secondApplied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: secondPreview.reviewId,
              requestId: SkillOperationRequestId.make("req-nowt-1step"),
            });
            assert.strictEqual(secondApplied.operation.status, "applied");
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "re-proves the requested destination against the sealed witness before step 0 exclude write (R-78)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const threadNoWt = ThreadId.make("thread-c3-r78-exclude-cut");
          fx.rows.threads.set(threadNoWt, fx.makeThread(null, PROJECT_1, threadNoWt));
          const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");
          const excludeBefore = NodeFS.existsSync(excludePath)
            ? NodeFS.readFileSync(excludePath, "utf8")
            : null;
          let excludeSyncCalls = 0;

          const cutLayer = fx.buildRuntimeLayer({
            wrapJournal: (real) => ({
              ...real,
              reserve: (input, admission) =>
                Effect.tap(real.reserve(input, admission), (reserved) =>
                  Effect.sync(() => {
                    if (reserved.kind === "reserved") {
                      // Remove the thread binding after reservation commits and before step 0 runs.
                      fx.rows.threads.delete(threadNoWt);
                    }
                  }),
                ),
            }),
            wrapExcludes: (real) => ({
              ...real,
              sync: (input) => {
                excludeSyncCalls += 1;
                return real.sync(input);
              },
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r78-exclude-cut",
              componentId: "r78-cut",
              skillMd: "---\nname: r78-cut\ndescription: R-78 exclude boundary proof\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "checkout", projectId: PROJECT_1, threadId: threadNoWt },
              leaf: "R78-Exclude-Cut",
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return;
            assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);

            const applied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make("req-r78-exclude-cut"),
            });
            assert.strictEqual(excludeSyncCalls, 0);
            assert.strictEqual(applied.operation.steps[0]?.state, "pending");
            assert.strictEqual(applied.operation.status, "repair-required");
            assert.strictEqual(
              NodeFS.existsSync(excludePath) ? NodeFS.readFileSync(excludePath, "utf8") : null,
              excludeBefore,
            );
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "R78-Exclude-Cut")),
            );
          }).pipe(Effect.provide(cutLayer));
        }),
      ),
  );

  it.live(
    "conflicts when info/exclude drifts before step 0 under lock and blocks stage creation on 2-step negation drift (R-69)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");
          const gitignorePath = fx.path.join(fx.repo, ".gitignore");
          let mode: "none" | "external-different" | "external-exact" | "negate-after-step0" =
            "none";
          let publishDispatches = 0;

          const racedLayer = fx.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              publishCopy: (...args) =>
                Effect.suspend(() => {
                  publishDispatches += 1;
                  return real.publishCopy(...args);
                }),
            }),
            wrapExcludes: (real) => ({
              ...real,
              sync: (input) =>
                Effect.gen(function* () {
                  if (mode === "external-different") {
                    NodeFS.writeFileSync(
                      excludePath,
                      `# BEGIN T3-SKILLS ${ENV_ID}\n/.t3-skill-stage-*\n/.t3-skill-quarantine-*\n/.agents/skills/.t3-skill-swap-*\n/.agents/skills/external-link\n# END T3-SKILLS ${ENV_ID}\n`,
                    );
                  } else if (mode === "external-exact") {
                    NodeFS.writeFileSync(
                      excludePath,
                      `# BEGIN T3-SKILLS ${ENV_ID}\n/.t3-skill-stage-*\n/.t3-skill-quarantine-*\n/.agents/skills/.t3-skill-swap-*\n# END T3-SKILLS ${ENV_ID}\n`,
                    );
                  }
                  const outcome = yield* real.sync(input);
                  if (mode === "negate-after-step0") {
                    NodeFS.writeFileSync(gitignorePath, "!/.t3-skill-stage-*\n");
                  }
                  return outcome;
                }),
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r69",
              componentId: "r69",
              skillMd:
                "---\nname: r69\ndescription: Exclude preimage and pre-stage gate\n---\nBody\n",
            });

            // External edit with a different managed block between Seal and step 0:
            // under-lock preimage check conflicts without overwriting and observation settles as repair-required.
            mode = "external-different";
            publishDispatches = 0;
            const previewDiff = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "R69-Diff",
              ref,
            });
            assert.strictEqual(previewDiff.status, "ready");
            if (previewDiff.status !== "ready") return;
            const appliedDiff = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: previewDiff.reviewId,
              requestId: SkillOperationRequestId.make("req-r69-diff"),
            });
            assert.strictEqual(appliedDiff.operation.status, "repair-required");
            assert.strictEqual(appliedDiff.operation.steps[0]?.state, "pending");
            assert.strictEqual(publishDispatches, 0);
            assert.include(
              NodeFS.readFileSync(excludePath, "utf8"),
              "/.agents/skills/external-link",
            );
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "R69-Diff")),
            );

            // External edit writing the exact expected block between Seal and step 0 also conflicts under lock.
            NodeFS.writeFileSync(excludePath, "");
            mode = "external-exact";
            publishDispatches = 0;
            const previewExact = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "R69-Exact",
              ref,
            });
            assert.strictEqual(previewExact.status, "ready");
            if (previewExact.status !== "ready") return;
            const appliedExact = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: previewExact.reviewId,
              requestId: SkillOperationRequestId.make("req-r69-exact"),
            });
            assert.strictEqual(appliedExact.operation.status, "repair-required");
            assert.strictEqual(appliedExact.operation.steps[0]?.state, "pending");
            assert.strictEqual(publishDispatches, 0);
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "R69-Exact")),
            );

            // Negating .gitignore added after step 0 marks done blocks step 1 before worker dispatch.
            NodeFS.writeFileSync(excludePath, "");
            mode = "negate-after-step0";
            publishDispatches = 0;
            const previewNegate = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "R69-Negate",
              ref,
            });
            assert.strictEqual(previewNegate.status, "ready");
            if (previewNegate.status !== "ready") return;
            assert.deepStrictEqual(previewNegate.steps, ["ensure-git-exclude", "publish-copy"]);
            const appliedNegate = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: previewNegate.reviewId,
              requestId: SkillOperationRequestId.make("req-r69-negate"),
            });
            assert.strictEqual(appliedNegate.operation.status, "partial");
            assert.strictEqual(publishDispatches, 0);
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "R69-Negate")),
            );
          }).pipe(Effect.provide(racedLayer));
        }),
      ),
  );

  it.live(
    "refuses fresh Copy when a foreign case-folded sibling exists without touching it (R-70)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const neutralDir = fx.path.join(fx.repo, ".agents", "skills");

          // Detect whether the host volume is case-sensitive.
          const upperProbe = fx.path.join(fx.root, "CaseProbe");
          const lowerProbe = fx.path.join(fx.root, "caseprobe");
          NodeFS.mkdirSync(upperProbe);
          const isCaseSensitiveVolume = !NodeFS.existsSync(lowerProbe);
          NodeFS.rmSync(upperProbe, { recursive: true, force: true });

          const foreignDir = fx.path.join(neutralDir, "Example");
          const foreignSkillMd = fx.path.join(foreignDir, "SKILL.md");
          NodeFS.mkdirSync(foreignDir, { recursive: true });
          NodeFS.writeFileSync(
            foreignSkillMd,
            "---\nname: foreign\ndescription: Untouched\n---\nKeep\n",
          );

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r70",
              componentId: "r70",
              skillMd: "---\nname: r70\ndescription: Folded sibling check\n---\nNew\n",
            });

            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "example",
              ref,
            });
            assert.deepStrictEqual(preview, { status: "refused", reason: "target-occupied" });
            assert.strictEqual(
              NodeFS.readFileSync(foreignSkillMd, "utf8"),
              "---\nname: foreign\ndescription: Untouched\n---\nKeep\n",
            );

            // On case-sensitive volumes (Linux ext4/tmpfs), also prove the two spellings cannot
            // coexist even when a foreign sibling is created between Preview and Apply.
            if (!isCaseSensitiveVolume) {
              return;
            }
            const racePreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "raced",
              ref,
            });
            assert.strictEqual(racePreview.status, "ready");
            if (racePreview.status !== "ready") return;
            const racedSiblingDir = fx.path.join(neutralDir, "Raced");
            const racedSkillMd = fx.path.join(racedSiblingDir, "SKILL.md");
            NodeFS.mkdirSync(racedSiblingDir, { recursive: true });
            NodeFS.writeFileSync(racedSkillMd, "foreign-raced\n");
            const racedErr = yield* Effect.flip(
              placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: racePreview.reviewId,
                requestId: SkillOperationRequestId.make("req-r70-raced"),
              }),
            );
            assert.strictEqual(racedErr.reason, "changed");
            assert.strictEqual(NodeFS.readFileSync(racedSkillMd, "utf8"), "foreign-raced\n");
            assert.isFalse(NodeFS.existsSync(fx.path.join(neutralDir, "raced")));
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "refuses Copy preview with typed limit when the proved checkout witness exceeds 8192 JSON bytes (P2-5 / R-71)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          // Build a legal POSIX workspace path (~520 bytes) using 0x1f bytes (each escapes to 6 JSON bytes
          // as \u001f across workspaceRoot, boundaryPath, commonDirPath, and gitDirPath -> > 8192 JSON bytes).
          const seg = `w${"\x1f".repeat(120)}`;
          const deepRepo = fx.path.join(fx.root, seg, seg, seg, "r");
          yield* fx.fs.makeDirectory(fx.path.join(deepRepo, ".agents", "skills"), {
            recursive: true,
          });
          initGitRepo(deepRepo);
          const deepProject = ProjectId.make("project-deep-witness");
          fx.rows.projects.set(deepProject, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: deepProject,
            title: "Deep Witness Repo",
            workspaceRoot: deepRepo,
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r71-limit",
              componentId: "lim",
              skillMd: "---\nname: lim\ndescription: Oversized witness\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: deepProject },
              leaf: "Oversized-Witness",
              ref,
            });
            assert.deepStrictEqual(preview, { status: "refused", reason: "limit" });
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(deepRepo, ".agents", "skills", "Oversized-Witness")),
            );
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "settles failed final Copy commit by observation to repair-required when SQLite recovers, and names opId on persistent storage unavailability (P2-6 / R-71)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let rollbackTriggered = false;

          const rollbackLayer = fx.buildRuntimeLayer({
            wrapStore: (real) => ({
              ...real,
              insertCopyPlacement: (draft, receipt) =>
                Effect.gen(function* () {
                  yield* real.insertCopyPlacement(draft, receipt);
                  rollbackTriggered = true;
                  return yield* new SqlError.SqlError({
                    reason: new SqlError.UnknownError({
                      cause: new Error("injected SQLite rollback at marker-and-row commit"),
                    }),
                  });
                }),
            }),
          });

          const reqId = SkillOperationRequestId.make("req-rollback-commit");
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const store = yield* SkillPlacementStore;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-rollback",
              componentId: "rb",
              skillMd: "---\nname: rb\ndescription: Rollback test\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Rollback-Leaf",
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return yield* Effect.die("expected ready preview");

            // Transient SQL error inside commitApplied rolls back marker, finish, and placement,
            // then settles live by observation to repair-required (never leaving the op pending).
            const settled = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: reqId,
            });
            assert.isTrue(rollbackTriggered);
            assert.strictEqual(settled.receipt, "reserved");
            assert.strictEqual(settled.operation.status, "repair-required");
            assert.strictEqual(settled.operation.steps.at(-1)?.state, "pending");
            assert.lengthOf(yield* store.listPlacementsByProject(PROJECT_1), 0);
            assert.isTrue(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "Rollback-Leaf")),
            );
            const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
            assert.strictEqual(persisted?.status, "repair-required");
          }).pipe(Effect.provide(rollbackLayer));

          // R-76: defect and interrupt inside commitApplied (placement hook) roll back SQLite
          // and settle live via observation to repair-required under the owner mask, never leaving pending.
          for (const exitKind of ["writer-defect", "writer-interrupted"] as const) {
            const fxExit = yield* createFixture();
            let recoveryFinishes = 0;
            const exitLayer = fxExit.buildRuntimeLayer({
              wrapStore: (real) => ({
                ...real,
                insertCopyPlacement: (draft, receipt) =>
                  Effect.andThen(
                    real.insertCopyPlacement(draft, receipt),
                    exitKind === "writer-defect"
                      ? Effect.die(new Error("boom inside placement hook"))
                      : Effect.interrupt,
                  ),
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (opId, status, details) => {
                  if (status === "repair-required") {
                    recoveryFinishes += 1;
                  }
                  return real.finish(opId, status, details);
                },
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              const store = yield* SkillPlacementStore;
              yield* executor.classifyOnStart();

              const ref = yield* fxExit.importPackage(library, {
                packageId: `ws-r76-${exitKind}`,
                componentId: "r76",
                skillMd: "---\nname: r76\ndescription: Writer exit test\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: `R76-${exitKind}`,
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return yield* Effect.die("expected ready preview");

              const exitReqId = SkillOperationRequestId.make(`req-r76-${exitKind}`);
              const settled = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: exitReqId,
              });
              assert.strictEqual(settled.receipt, "reserved");
              assert.strictEqual(settled.operation.status, "repair-required");
              assert.strictEqual(settled.operation.steps.at(-1)?.state, "pending");
              assert.strictEqual(recoveryFinishes, 1);
              assert.lengthOf(yield* store.listPlacementsByProject(PROJECT_1), 0);
              assert.isTrue(
                NodeFS.existsSync(
                  fxExit.path.join(fxExit.repo, ".agents", "skills", `R76-${exitKind}`),
                ),
              );
              const persisted = yield* journal.findByRequest(SESSION.sessionId, exitReqId);
              assert.strictEqual(persisted?.status, "repair-required");

              const replay = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: exitReqId,
              });
              assert.strictEqual(replay.receipt, "existing");
              assert.strictEqual(replay.operation.opId, settled.operation.opId);
              assert.strictEqual(replay.operation.status, "repair-required");
            }).pipe(Effect.provide(exitLayer));
          }

          // Persistent SQLite unavailability during fallback settlement returns storage-error naming opId,
          // leaving the op pending until startup settles it to repair-required.
          let failFinish = true;
          const downLayer = fx.buildRuntimeLayer({
            wrapJournal: (real) => ({
              ...real,
              finish: (opId, status, details) =>
                failFinish
                  ? Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: new Error("persistent sqlite unavailability"),
                        }),
                      }),
                    )
                  : real.finish(opId, status, details),
            }),
          });
          const downReqId = SkillOperationRequestId.make("req-rollback-sqlite-down");
          const downOpId = yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-rollback-down",
              componentId: "rb-down",
              skillMd: "---\nname: rb-down\ndescription: Down test\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Rollback-Down-Leaf",
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return yield* Effect.die("expected ready preview");

            const err = yield* Effect.flip(
              placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: downReqId,
              }),
            );
            assert.strictEqual(err.reason, "storage-error");
            const pendingOp = yield* journal.findByRequest(SESSION.sessionId, downReqId);
            assert.isDefined(pendingOp);
            assert.strictEqual(pendingOp?.status, "pending");
            assert.strictEqual(err.opId, pendingOp?.opId);
            return pendingOp!.opId;
          }).pipe(Effect.provide(downLayer));

          failFinish = false;
          const restartLayer = fx.buildRuntimeLayer();
          yield* Effect.gen(function* () {
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const report = yield* executor.classifyOnStart();
            assert.strictEqual(report.readiness, "ready");
            assert.deepStrictEqual(report.outcomes, [
              { opId: downOpId, status: "repair-required" },
            ]);
            const settled = yield* journal.findById(downOpId, { includePaths: true });
            assert.strictEqual(settled?.status, "repair-required");
          }).pipe(Effect.provide(restartLayer));
        }),
      ),
  );

  it.live(
    "binds post-reserve settlement receipt reads to opId, refuses local-snapshot writes on unreadable evidence, and preserves pending receipt when refresh fails (R-77)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;

          // 1. read-after-recovery: final SQL fails, recovery finish succeeds, then post-recovery
          // findByRequest fails -> caller receives storage-error naming the reserved opId.
          {
            const fx = yield* createFixture();
            let recoveryFinishes = 0;
            let failNextRead = false;
            const layer = fx.buildRuntimeLayer({
              wrapStore: (real) => ({
                ...real,
                insertCopyPlacement: (draft, receipt) =>
                  Effect.andThen(
                    real.insertCopyPlacement(draft, receipt),
                    Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: new Error("injected final settlement SQL error"),
                        }),
                      }),
                    ),
                  ),
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (opId, status, details) =>
                  Effect.tap(real.finish(opId, status, details), () =>
                    Effect.sync(() => {
                      if (status === "repair-required") {
                        recoveryFinishes += 1;
                        failNextRead = true;
                      }
                    }),
                  ),
                findByRequest: (sessionId, requestId) =>
                  Effect.suspend(() => {
                    if (failNextRead) {
                      failNextRead = false;
                      return Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: new Error("injected post-recovery read failure"),
                          }),
                        }),
                      );
                    }
                    return real.findByRequest(sessionId, requestId);
                  }),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: "ws-r77-read-after-recovery",
                componentId: "r77a",
                skillMd: "---\nname: r77a\ndescription: R-77 post-recovery read\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R77-Post-Recovery",
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;

              const reqId = SkillOperationRequestId.make("req-r77-read-after-recovery");
              const err = yield* Effect.flip(
                placements.applyCopyInstall({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: reqId,
                }),
              );
              const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
              assert.isDefined(persisted);
              assert.strictEqual(persisted?.status, "repair-required");
              assert.strictEqual(recoveryFinishes, 1);
              assert.strictEqual(err.reason, "storage-error");
              assert.strictEqual(err.opId, persisted?.opId);

              const replay = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              });
              assert.strictEqual(replay.receipt, "existing");
              assert.strictEqual(replay.operation.opId, persisted?.opId);
              assert.strictEqual(replay.operation.status, "repair-required");
            }).pipe(Effect.provide(layer));
          }

          // 2. read-before-recovery-fails: final SQL fails and the subsequent evidence read fails ->
          // storage-error naming opId with ZERO recovery finishes written from local snapshot.
          {
            const fx = yield* createFixture();
            let recoveryFinishes = 0;
            let failNextRead = false;
            const layer = fx.buildRuntimeLayer({
              wrapStore: (real) => ({
                ...real,
                insertCopyPlacement: (draft, receipt) =>
                  Effect.andThen(
                    real.insertCopyPlacement(draft, receipt),
                    Effect.sync(() => {
                      failNextRead = true;
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new SqlError.SqlError({
                            reason: new SqlError.UnknownError({
                              cause: new Error("injected final settlement SQL error"),
                            }),
                          }),
                        ),
                      ),
                    ),
                  ),
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (opId, status, details) => {
                  if (status === "repair-required") {
                    recoveryFinishes += 1;
                  }
                  return real.finish(opId, status, details);
                },
                findByRequest: (sessionId, requestId) =>
                  Effect.suspend(() => {
                    if (failNextRead) {
                      failNextRead = false;
                      return Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: new Error("injected evidence read failure"),
                          }),
                        }),
                      );
                    }
                    return real.findByRequest(sessionId, requestId);
                  }),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: "ws-r77-unreadable-evidence",
                componentId: "r77b",
                skillMd: "---\nname: r77b\ndescription: R-77 unreadable evidence\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R77-Unreadable-Evidence",
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;

              const reqId = SkillOperationRequestId.make("req-r77-unreadable-evidence");
              const err = yield* Effect.flip(
                placements.applyCopyInstall({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: reqId,
                }),
              );
              const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
              assert.isDefined(persisted);
              assert.strictEqual(persisted?.status, "pending");
              assert.strictEqual(recoveryFinishes, 0);
              assert.strictEqual(err.reason, "storage-error");
              assert.strictEqual(err.opId, persisted?.opId);
            }).pipe(Effect.provide(layer));
          }

          // 3. receipt-refresh-read: persistent finish outage leaves op pending; exact replay reads
          // pending receipt, then best-effort refresh fails -> caller keeps already-read pending receipt (R-59).
          {
            const fx = yield* createFixture();
            let failRefreshRead = false;
            let readsDuringReplay = 0;
            const layer = fx.buildRuntimeLayer({
              wrapJournal: (real) => ({
                ...real,
                finish: () =>
                  Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.UnknownError({
                        cause: new Error("persistent settlement outage"),
                      }),
                    }),
                  ),
                findByRequest: (sessionId, requestId) =>
                  Effect.suspend(() => {
                    if (failRefreshRead) {
                      readsDuringReplay += 1;
                      if (readsDuringReplay === 2) {
                        return Effect.fail(
                          new SqlError.SqlError({
                            reason: new SqlError.UnknownError({
                              cause: new Error("injected refresh read error"),
                            }),
                          }),
                        );
                      }
                    }
                    return real.findByRequest(sessionId, requestId);
                  }),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: "ws-r77-refresh-read",
                componentId: "r77c",
                skillMd: "---\nname: r77c\ndescription: R-77 refresh read\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R77-Refresh-Read",
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;

              const reqId = SkillOperationRequestId.make("req-r77-refresh-read");
              const firstErr = yield* Effect.flip(
                placements.applyCopyInstall({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: reqId,
                }),
              );
              assert.strictEqual(firstErr.reason, "storage-error");
              assert.isDefined(firstErr.opId);

              failRefreshRead = true;
              const replay = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              });
              failRefreshRead = false;
              assert.strictEqual(readsDuringReplay, 2);
              assert.strictEqual(replay.receipt, "existing");
              assert.strictEqual(replay.operation.opId, firstErr.opId);
              assert.strictEqual(replay.operation.status, "pending");

              const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
              assert.strictEqual(persisted?.status, "pending");
            }).pipe(Effect.provide(layer));
          }
        }),
      ),
  );

  it.live(
    "settles worker-lost, result-undeliverable, and typed worker io on step 1 publishCopy after exclude step completes by observation without resending (P2-8 / R-72 / R-76)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          for (const [reason, runPublishFirst, expectedStatus] of [
            ["worker-lost", false, "partial"],
            ["result-undeliverable", false, "partial"],
            ["result-undeliverable", true, "repair-required"],
            ["io", false, "partial"],
            ["io", true, "repair-required"],
          ] as const) {
            const fx = yield* createFixture();
            let publishCalls = 0;
            const lostLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishCopy: (...args) =>
                  Effect.suspend(() => {
                    publishCalls += 1;
                    const failDelivery = Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason }),
                    );
                    return runPublishFirst
                      ? Effect.andThen(real.publishCopy(...args), failDelivery)
                      : failDelivery;
                  }),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: `ws-r72-${reason}-${String(runPublishFirst)}`,
                componentId: "r72",
                skillMd: "---\nname: r72\ndescription: Delivery loss after step 0\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "Delivery-Loss",
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;
              assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);

              const applied = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: SkillOperationRequestId.make(
                  `req-r72-${reason}-${String(runPublishFirst)}`,
                ),
              });
              assert.strictEqual(publishCalls, 1);
              assert.strictEqual(applied.operation.status, expectedStatus);
              assert.strictEqual(applied.operation.steps[0]?.state, "done");
              assert.strictEqual(applied.operation.steps[1]?.state, "pending");
              assert.strictEqual(
                NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "Delivery-Loss")),
                runPublishFirst,
              );
            }).pipe(Effect.provide(lostLayer));
          }
        }),
      ),
  );

  it.live(
    "handles physical collision across aliased project registrations, case-folded leaf collision, unlinked non-blocking (R-25), and never adopts existing leaves",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          // Register PROJECT_2 pointing at the exact same physical directory as PROJECT_1.
          fx.rows.projects.set(PROJECT_2, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: PROJECT_2,
            title: "Project Alias",
            workspaceRoot: fx.repo,
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const store = yield* SkillPlacementStore;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-collide",
              componentId: "col",
              skillMd: "---\nname: col\ndescription: Collision test\n---\nBody\n",
            });

            // Install "Alpha" under PROJECT_1.
            const first = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Alpha",
              ref,
            });
            assert.strictEqual(first.status, "ready");
            if (first.status !== "ready") return;
            const applied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: first.reviewId,
              requestId: SkillOperationRequestId.make("req-alpha-1"),
            });
            assert.strictEqual(applied.operation.status, "applied");

            // Remove the directory on disk to test pure DB store collision checks (physical & case-folded)!
            const alphaPath = fx.path.join(fx.repo, ".agents", "skills", "Alpha");
            const copiedBytes = NodeFS.readFileSync(fx.path.join(alphaPath, "SKILL.md"));
            NodeFS.rmSync(alphaPath, { recursive: true, force: true });

            // Case-folded semantic collision under PROJECT_1 ("alpha" vs "Alpha") refuses with target-conflict.
            const caseFolded = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "alpha",
              ref,
            });
            assert.deepStrictEqual(caseFolded, { status: "refused", reason: "target-conflict" });

            // Physical key collision beneath aliased registration PROJECT_2 refuses with physical-conflict.
            const aliased = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_2 },
              leaf: "ALPHA",
              ref,
            });
            assert.deepStrictEqual(aliased, { status: "refused", reason: "physical-conflict" });

            // Existing leaf on disk (even with valid copied provenance!) is refused as target-occupied, never adopted.
            const foreignDir = fx.path.join(fx.repo, ".agents", "skills", "Foreign-Provenance");
            NodeFS.mkdirSync(foreignDir, { recursive: true });
            NodeFS.writeFileSync(fx.path.join(foreignDir, "SKILL.md"), copiedBytes);
            const occupied = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Foreign-Provenance",
              ref,
            });
            assert.deepStrictEqual(occupied, { status: "refused", reason: "target-occupied" });

            // Unlinked Link placement with missing realization does NOT block a fresh Copy at the same name (R-25).
            const storedAlpha = yield* store.findPlacementByLastOperationId(applied.operation.opId);
            assert.isTrue(Option.isSome(storedAlpha));
            if (Option.isNone(storedAlpha)) return;
            const unlinkedId = "9".repeat(32);
            const digest = `sha256:${"e".repeat(64)}` as LibraryContentDigest;
            yield* sql`
              INSERT INTO skill_placements (
                placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
                mode, package_id, revision_id, component_id, intent, installed_fingerprint,
                materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at
              ) VALUES (
                ${unlinkedId}, 'project', ${PROJECT_1}, NULL, '.agents/skills', 'Reusable', 'reusable',
                'link', ${ref.packageId}, ${ref.revisionId}, ${ref.componentId}, 'unlinked', NULL,
                ${digest}, 0, 2, 1, 2
              )
            `;
            yield* sql`
              INSERT INTO skill_realizations (
                placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
                leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
                observed_state
              ) VALUES (
                ${unlinkedId}, 'registered', 'neutral',
                ${JSON.stringify(storedAlpha.value.realizations[0]!.checkoutLocator)},
                ${storedAlpha.value.realizations[0]!.ownedRootId},
                'Reusable', 'reusable', 'dev:1:ino:999', '/store/reusable', NULL, ${ref.revisionId},
                'missing'
              )
            `;
            const reusablePreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Reusable",
              ref,
            });
            assert.strictEqual(reusablePreview.status, "ready");
            if (reusablePreview.status !== "ready") return;
            const worktree = fx.path.join(fx.root, "link-collision-worktree");
            runGit(fx.repo, "worktree", "add", "--detach", worktree);
            yield* fx.fs.writeFileString(
              fx.path.join(runGit(worktree, "rev-parse", "--absolute-git-dir"), T3_WORKTREE_MARKER),
              "t3\n",
            );
            yield* fx.fs.makeDirectory(fx.path.join(worktree, ".agents", "skills"), {
              recursive: true,
            });
            fx.rows.threads.set(THREAD_1, fx.makeThread(worktree));
            yield* sql`UPDATE skill_placements SET intent = 'active' WHERE placement_id = ${unlinkedId}`;
            const checkPreview = (
              destination: Parameters<typeof placements.previewCopyInstall>[0]["destination"],
            ) =>
              placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination,
                leaf: "Reusable",
                ref,
              });
            const physical = yield* checkPreview({ kind: "registered", projectId: PROJECT_2 });
            const logical = yield* checkPreview({
              kind: "checkout",
              projectId: PROJECT_1,
              threadId: THREAD_1,
            });
            assert.deepStrictEqual(
              [physical, logical],
              [
                { status: "refused", reason: "physical-conflict" },
                { status: "refused", reason: "target-conflict" },
              ],
            );
            yield* sql`UPDATE skill_placements SET intent = 'unlinked' WHERE placement_id = ${unlinkedId}`;
            const reusableApplied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: reusablePreview.reviewId,
              requestId: SkillOperationRequestId.make("req-reusable"),
            });
            assert.strictEqual(reusableApplied.operation.status, "applied");
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live("drains an in-flight publishCopy atomically to applied when stop arrives mid-step", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fxDrain = yield* createFixture();
        const reachedPublish = Deferred.makeUnsafe<void>();
        const releasePublish = Deferred.makeUnsafe<void>();
        const drainLayer = fxDrain.buildRuntimeLayer({
          wrapWorker: (real) => ({
            ...real,
            publishCopy: (...args) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(reachedPublish, undefined);
                yield* Deferred.await(releasePublish);
                return yield* real.publishCopy(...args);
              }),
          }),
        });
        yield* Effect.gen(function* () {
          const placements = yield* SkillPlacements;
          const library = yield* PackageLibrary.PackageLibrary;
          const executor = yield* Executor.SkillOperationExecutor;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          yield* executor.classifyOnStart();

          const ref = yield* fxDrain.importPackage(library, {
            packageId: "ws-drain",
            componentId: "drain",
            skillMd: "---\nname: drain\ndescription: In-flight drain test\n---\nBody\n",
          });
          const preview = yield* placements.previewCopyInstall({
            session: SESSION,
            environmentId: ENV_ID,
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "Drain-Leaf",
            ref,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return;
          assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);

          const reqId = SkillOperationRequestId.make("req-drain-stop");
          const runFiber = yield* Effect.forkScoped(
            placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: reqId,
            }),
          );
          yield* Deferred.await(reachedPublish);
          const stopFiber = yield* Effect.forkScoped(executor.stop(), { startImmediately: true });
          yield* Deferred.succeed(releasePublish, undefined);
          yield* Fiber.await(stopFiber);
          const result = yield* Fiber.await(runFiber);
          assert.isTrue(Exit.isSuccess(result));
          const row = yield* journal.findByRequest(SESSION.sessionId, reqId);
          assert.strictEqual(row?.status, "applied");
          assert.lengthOf(yield* store.listPlacementsByProject(PROJECT_1), 1);
        }).pipe(Effect.provide(drainLayer));
      }),
    ),
  );

  it.live(
    "stops cleanly between step 0 commit and step 1 via loop-top check without dispatching publishCopy",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fxBetween = yield* createFixture();
          const step0Committed = Deferred.makeUnsafe<void>();
          const releaseAfterStep0Commit = Deferred.makeUnsafe<void>();
          let betweenPublishCalls = 0;
          const betweenLayer = fxBetween.buildRuntimeLayer({
            wrapJournal: (real, sql) => ({
              ...real,
              markStepDone: (opId, ordinal, receipt) =>
                Effect.gen(function* () {
                  const res = yield* real.markStepDone(opId, ordinal, receipt);
                  if (ordinal === 0) {
                    yield* sql.afterCommit(
                      Effect.gen(function* () {
                        yield* Deferred.succeed(step0Committed, undefined);
                        yield* Deferred.await(releaseAfterStep0Commit);
                      }),
                    );
                  }
                  return res;
                }),
            }),
            wrapWorker: (real) => ({
              ...real,
              publishCopy: (...args) =>
                Effect.suspend(() => {
                  betweenPublishCalls += 1;
                  return real.publishCopy(...args);
                }),
            }),
          });
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const store = yield* SkillPlacementStore;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const ref = yield* fxBetween.importPackage(library, {
              packageId: "ws-between",
              componentId: "between",
              skillMd: "---\nname: between\ndescription: Between-step stop\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Between-Leaf",
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return;
            assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);

            const reqId = SkillOperationRequestId.make("req-between-stop");
            const runFiber = yield* Effect.forkScoped(
              placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              }),
            );
            // Gate fires after step 0's durable SQLite transaction has committed and before
            // the executor enters iteration 1's loop-top stopping check.
            yield* Deferred.await(step0Committed);
            const midRow = yield* journal.findByRequest(SESSION.sessionId, reqId);
            assert.strictEqual(midRow?.status, "pending");
            assert.strictEqual(midRow?.steps[0]?.state, "done");
            assert.strictEqual(midRow?.steps[1]?.state, "pending");
            assert.strictEqual(betweenPublishCalls, 0);

            const stopFiber = yield* Effect.forkScoped(executor.stop(), { startImmediately: true });
            yield* Deferred.succeed(releaseAfterStep0Commit, undefined);
            yield* Fiber.await(stopFiber);
            const result = yield* Fiber.await(runFiber);
            assert.isTrue(Exit.isSuccess(result));
            const row = yield* journal.findByRequest(SESSION.sessionId, reqId);
            assert.strictEqual(betweenPublishCalls, 0);
            assert.strictEqual(row?.status, "partial");
            assert.strictEqual(row?.steps[0]?.state, "done");
            assert.strictEqual(row?.steps[1]?.state, "pending");
            assert.isFalse(
              NodeFS.existsSync(
                fxBetween.path.join(fxBetween.repo, ".agents", "skills", "Between-Leaf"),
              ),
            );
            assert.lengthOf(yield* store.listPlacementsByProject(PROJECT_1), 0);
            const claims = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${row!.opId}
            `;
            assert.strictEqual(claims[0]?.count, 0);
          }).pipe(Effect.provide(betweenLayer));
        }),
      ),
  );

  it.live(
    "retains live claims across restart when the worker crashes after writing the native stage and before rename",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fxStage = yield* createFixture();
          const executable = yield* HostProcess.ExecutablePath;
          const workerMainUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillMutationWorkerMain.ts", import.meta.url)),
          ).href;
          const treeNativeUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillTreeNative.ts", import.meta.url)),
          ).href;
          let failStageFinish = false;
          let sawWorkerExit = false;
          const stageLayer = fxStage.buildRuntimeLayer({
            workerConfig: {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)};
import { openSkillTreeNative } from ${JSON.stringify(treeNativeUrl)};
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    return {
      ...library,
      native: {
        ...library.native,
        rename: (srcFd, srcName, dstFd, dstName, mode) => {
          if (srcName.startsWith(".t3-skill-stage-")) {
            process.exit(1);
          }
          return library.native.rename(srcFd, srcName, dstFd, dstName, mode);
        },
      },
    };
  },
});`,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
              onEvent: (event) => {
                if (event.type === "exit") {
                  sawWorkerExit = true;
                }
              },
            },
            wrapWorker: (real) => ({
              ...real,
              publishCopy: (...args) =>
                real.publishCopy(...args).pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      failStageFinish = true;
                    }),
                  ),
                ),
            }),
            wrapJournal: (real) => ({
              ...real,
              finish: (opId, status, details) =>
                Effect.suspend(() =>
                  failStageFinish
                    ? Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: new Error("simulated outage at native stage cut"),
                          }),
                        }),
                      )
                    : real.finish(opId, status, details),
                ),
            }),
          });
          const stageRef = yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const ref = yield* fxStage.importPackage(library, {
              packageId: "ws-stage-live",
              componentId: "stg-live",
              skillMd: "---\nname: stg-live\ndescription: Live stage cut\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Stage-Leaf",
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return yield* Effect.die("expected ready");

            const stageReqId = SkillOperationRequestId.make("req-stage-live-cut");
            const crashErr = yield* Effect.flip(
              placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: stageReqId,
              }),
            );
            assert.isTrue(sawWorkerExit);
            assert.strictEqual(crashErr.reason, "storage-error");
            assert.isDefined(crashErr.opId);
            const realStageDir = fxStage.path.join(
              fxStage.repo,
              `.t3-skill-stage-${crashErr.opId!}`,
            );
            assert.isTrue(NodeFS.existsSync(fxStage.path.join(realStageDir, "SKILL.md")));
            assert.isFalse(
              NodeFS.existsSync(fxStage.path.join(fxStage.repo, ".agents", "skills", "Stage-Leaf")),
            );
            const pending = yield* journal.findByRequest(SESSION.sessionId, stageReqId);
            assert.strictEqual(pending?.opId, crashErr.opId);
            assert.strictEqual(pending?.status, "pending");
            assert.strictEqual(pending?.steps[0]?.state, "done");
            assert.strictEqual(pending?.steps[1]?.state, "pending");
            const claimsBeforeRestart = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${crashErr.opId!}
            `;
            assert.isAbove(claimsBeforeRestart[0]?.count ?? 0, 0);

            // Live claim on the pending native stage cut blocks a competing install on the same leaf before restart.
            const competingPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Stage-Leaf",
              ref,
            });
            assert.strictEqual(competingPreview.status, "ready");
            if (competingPreview.status === "ready") {
              const blocked = yield* Effect.flip(
                placements.applyCopyInstall({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: competingPreview.reviewId,
                  requestId: SkillOperationRequestId.make("req-stage-competing-before"),
                }),
              );
              assert.strictEqual(blocked.reason, "target-conflict");
            }
            return { opId: crashErr.opId!, ref };
          }).pipe(Effect.provide(stageLayer));

          // Restart classifies the real native stage cut as repair-required and retains its claim.
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            const sql = yield* SqlClient.SqlClient;
            const report = yield* executor.classifyOnStart();
            assert.deepStrictEqual(report.outcomes, [
              { opId: stageRef.opId, status: "repair-required" },
            ]);
            const claimsAfterRestart = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${stageRef.opId}
            `;
            assert.isAbove(claimsAfterRestart[0]?.count ?? 0, 0);
            const competingAfter = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Stage-Leaf",
              ref: stageRef.ref,
            });
            assert.strictEqual(competingAfter.status, "ready");
            if (competingAfter.status === "ready") {
              const blockedAfter = yield* Effect.flip(
                placements.applyCopyInstall({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: competingAfter.reviewId,
                  requestId: SkillOperationRequestId.make("req-stage-competing-after"),
                }),
              );
              assert.strictEqual(blockedAfter.reason, "target-conflict");
            }
          }).pipe(Effect.provide(fxStage.buildRuntimeLayer()));
        }),
      ),
  );

  it.live("settles an exclude-only crash cut to safe partial on restart and releases claims", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fxSafePartial = yield* createFixture();
        let failSafeFinish = false;
        const safePartialLayer = fxSafePartial.buildRuntimeLayer({
          wrapWorker: (real) => ({
            ...real,
            publishCopy: () =>
              Effect.suspend(() => {
                failSafeFinish = true;
                return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }));
              }),
          }),
          wrapJournal: (real) => ({
            ...real,
            finish: (opId, status, details) =>
              Effect.suspend(() =>
                failSafeFinish
                  ? Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: new Error("simulated outage after step 0"),
                        }),
                      }),
                    )
                  : real.finish(opId, status, details),
              ),
          }),
        });
        const safePartialOpId = yield* Effect.gen(function* () {
          const placements = yield* SkillPlacements;
          const library = yield* PackageLibrary.PackageLibrary;
          const executor = yield* Executor.SkillOperationExecutor;
          yield* executor.classifyOnStart();

          const ref = yield* fxSafePartial.importPackage(library, {
            packageId: "ws-safe-part",
            componentId: "sp",
            skillMd: "---\nname: sp\ndescription: Safe partial\n---\nBody\n",
          });
          const preview = yield* placements.previewCopyInstall({
            session: SESSION,
            environmentId: ENV_ID,
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "Safe-Partial-Leaf",
            ref,
          });
          assert.strictEqual(preview.status, "ready");
          if (preview.status !== "ready") return yield* Effect.die("expected ready");
          const crashErr = yield* Effect.flip(
            placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make("req-safe-partial"),
            }),
          );
          assert.strictEqual(crashErr.reason, "storage-error");
          assert.isDefined(crashErr.opId);
          return crashErr.opId!;
        }).pipe(Effect.provide(safePartialLayer));

        yield* Effect.gen(function* () {
          const executor = yield* Executor.SkillOperationExecutor;
          const sql = yield* SqlClient.SqlClient;
          const report = yield* executor.classifyOnStart();
          assert.deepStrictEqual(report.outcomes, [{ opId: safePartialOpId, status: "partial" }]);
          const claims = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${safePartialOpId}
          `;
          assert.strictEqual(claims[0]?.count, 0);
        }).pipe(Effect.provide(fxSafePartial.buildRuntimeLayer()));
      }),
    ),
  );

  it.live(
    "refuses alternate, protected, cleaned-up, structural-refusal, and missing-parent targets, and installs >16 MiB Copies",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();

          // Alternate parent (.agents/skills symlinked elsewhere).
          const altRepo = fx.path.join(fx.root, "alt-repo");
          const outsideSkills = fx.path.join(fx.root, "outside-skills");
          NodeFS.mkdirSync(fx.path.join(altRepo, ".agents"), { recursive: true });
          NodeFS.mkdirSync(outsideSkills, { recursive: true });
          NodeFS.symlinkSync(outsideSkills, fx.path.join(altRepo, ".agents", "skills"));
          const altProject = ProjectId.make("project-alt");
          fx.rows.projects.set(altProject, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: altProject,
            workspaceRoot: altRepo,
          });

          // Protected target inside server stateDir.
          const protectedDir = fx.path.join(fx.baseDir, "userdata", "protected-proj");
          NodeFS.mkdirSync(fx.path.join(protectedDir, ".agents", "skills"), { recursive: true });
          const protectedProject = ProjectId.make("project-protected");
          fx.rows.projects.set(protectedProject, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: protectedProject,
            workspaceRoot: protectedDir,
          });

          // Cleaned-up worktree (checkout-fallback).
          const goneWtPath = fx.path.join(fx.root, "gone-wt");
          runGit(fx.repo, "worktree", "add", "-q", "-b", "gone-branch", goneWtPath);
          const goneWtGitDir = runGit(
            goneWtPath,
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
          );
          NodeFS.writeFileSync(fx.path.join(goneWtGitDir, T3_WORKTREE_MARKER), "t3\n");
          NodeFS.rmSync(goneWtPath, { recursive: true, force: true });
          const goneThread = ThreadId.make("thread-gone");
          fx.rows.threads.set(goneThread, {
            ...fx.makeThread(goneWtPath, PROJECT_1),
            id: goneThread,
          });

          // Missing neutral parent in a live worktree -> parent-missing with guidance.
          const noParentWt = fx.path.join(fx.root, "noparent-wt");
          runGit(fx.repo, "worktree", "add", "-q", "-b", "noparent-branch", noParentWt);
          const noParentThread = ThreadId.make("thread-noparent");
          fx.rows.threads.set(noParentThread, {
            ...fx.makeThread(noParentWt, PROJECT_1),
            id: noParentThread,
          });

          // Registered linked worktree -> registered-git-file.
          const gitFileProject = ProjectId.make("project-gitfile");
          fx.rows.projects.set(gitFileProject, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: gitFileProject,
            workspaceRoot: noParentWt,
          });

          // Subdirectory worktree -> subdirectory-worktree.
          const subDir = fx.path.join(fx.repo, "apps", "web");
          const wtSubDir = fx.path.join(noParentWt, "apps", "web");
          NodeFS.mkdirSync(fx.path.join(subDir, ".agents", "skills"), { recursive: true });
          NodeFS.mkdirSync(fx.path.join(wtSubDir, ".agents", "skills"), { recursive: true });
          const subProject = ProjectId.make("project-sub-wt");
          fx.rows.projects.set(subProject, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: subProject,
            workspaceRoot: subDir,
          });
          const subWtThread = ThreadId.make("thread-sub-wt");
          fx.rows.threads.set(subWtThread, {
            ...fx.makeThread(wtSubDir, subProject),
            id: subWtThread,
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-scope",
              componentId: "sc",
              skillMd: "---\nname: sc\ndescription: Scope checks\n---\nBody\n",
            });

            const refusalCases = [
              {
                destination: { kind: "registered" as const, projectId: altProject },
                expectedReason: null,
                expectGuidance: false,
              },
              {
                destination: { kind: "registered" as const, projectId: protectedProject },
                expectedReason: "protected" as const,
                expectGuidance: false,
              },
              {
                destination: {
                  kind: "checkout" as const,
                  projectId: PROJECT_1,
                  threadId: goneThread,
                },
                expectedReason: "checkout-fallback" as const,
                expectGuidance: false,
              },
              {
                destination: {
                  kind: "checkout" as const,
                  projectId: PROJECT_1,
                  threadId: noParentThread,
                },
                expectedReason: "parent-missing" as const,
                expectGuidance: true,
              },
              {
                destination: { kind: "registered" as const, projectId: gitFileProject },
                expectedReason: "registered-git-file" as const,
                expectGuidance: false,
              },
              {
                destination: {
                  kind: "checkout" as const,
                  projectId: subProject,
                  threadId: subWtThread,
                },
                expectedReason: "subdirectory-worktree" as const,
                expectGuidance: false,
              },
            ] as const;

            for (const row of refusalCases) {
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: row.destination,
                leaf: "a",
                ref,
              });
              assert.strictEqual(preview.status, "refused");
              if (preview.status === "refused") {
                if (row.expectedReason !== null) {
                  assert.strictEqual(preview.reason, row.expectedReason);
                }
                if (row.expectGuidance) {
                  assert.isDefined(preview.guidance);
                }
              }
            }

            // > 16 MiB Copy fits native 32 MiB bound and still installs cleanly.
            const bigRef = yield* fx.importPackage(library, {
              packageId: "ws-big",
              componentId: "big",
              skillMd: "---\nname: big\ndescription: Large skill\n---\nBody\n",
              supportFiles: [
                { path: "assets/chunk-1.bin", bytes: Buffer.alloc(6 * 1024 * 1024, 1) },
                { path: "assets/chunk-2.bin", bytes: Buffer.alloc(6 * 1024 * 1024, 2) },
                { path: "assets/chunk-3.bin", bytes: Buffer.alloc(6 * 1024 * 1024, 3) },
              ],
            });
            const bigPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Big-Copy",
              ref: bigRef,
            });
            assert.strictEqual(bigPreview.status, "ready");
            if (bigPreview.status !== "ready") return;
            // C3 Preview states nothing about Undo until C4's encoder lands (A.19).
            assert.isFalse("undo" in bigPreview);
            assert.isFalse(
              Object.keys(bigPreview).some((key) => key.toLowerCase().includes("undo")),
            );
            const bigApplied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: bigPreview.reviewId,
              requestId: SkillOperationRequestId.make("req-big-copy"),
            });
            assert.strictEqual(bigApplied.operation.status, "applied");
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "refuses a 9 MiB SKILL.md from descriptor limits with zero server member reads and zero worker calls (P2-7 / R-73)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let serverReadFileCalls = 0;
          let serverBytesRead = 0;
          let workerPrepareCalls = 0;
          const trackedLayer = fx.buildRuntimeLayer({
            wrapLibrary: (real) => ({
              ...real,
              openRevision: (input) =>
                real.openRevision(input).pipe(
                  Effect.map((opened) => ({
                    ...opened,
                    readFile: (memberPath) =>
                      opened.readFile(memberPath).pipe(
                        Effect.tap((bytes) =>
                          Effect.sync(() => {
                            serverReadFileCalls += 1;
                            serverBytesRead += bytes.byteLength;
                          }),
                        ),
                      ),
                  })),
                ),
              readRevisionFile: (input) =>
                real.readRevisionFile(input).pipe(
                  Effect.tap((bytes) =>
                    Effect.sync(() => {
                      serverReadFileCalls += 1;
                      serverBytesRead += bytes.byteLength;
                    }),
                  ),
                ),
            }),
            wrapWorker: (real) => ({
              ...real,
              prepareCopy: (input) => {
                workerPrepareCalls += 1;
                return real.prepareCopy(input);
              },
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const oversizedSkillMd = `---\nname: huge\ndescription: Oversized definition\n---\n${"x".repeat(9 * 1024 * 1024)}\n`;
            const hugeRef = yield* fx.importPackage(library, {
              packageId: "ws-r73-huge",
              componentId: "huge",
              skillMd: oversizedSkillMd,
            });

            serverReadFileCalls = 0;
            serverBytesRead = 0;
            workerPrepareCalls = 0;

            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Huge-Skill",
              ref: hugeRef,
            });
            assert.deepStrictEqual(preview, { status: "refused", reason: "limit" });
            assert.strictEqual(serverReadFileCalls, 0);
            assert.strictEqual(serverBytesRead, 0);
            assert.strictEqual(workerPrepareCalls, 0);
          }).pipe(Effect.provide(trackedLayer));
        }),
      ),
  );

  it.live(
    "installs a max-bounds 512-file / 32 MiB Copy off-loop with zero server member reads and records R-66 observation round trips and bytes",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();

          let serverReadFileCalls = 0;
          let serverBytesRead = 0;
          let prepareCopyCalls = 0;
          let publishCopyCalls = 0;
          let observeCalls = 0;
          let listLeftoversCalls = 0;
          let observedTreeBytes = 0;
          let currentOp: string | null = null;
          let prepareLoopTurns = 0;
          let publishLoopTurns = 0;
          let loopHandle: ReturnType<typeof setImmediate> | null = null;
          const startLoopCounter = (which: "prepare" | "publish") => {
            const pump = () => {
              if (which === "prepare") {
                prepareLoopTurns += 1;
              } else {
                publishLoopTurns += 1;
              }
              loopHandle = setImmediate(pump);
            };
            loopHandle = setImmediate(pump);
          };
          const stopLoopCounter = () => {
            if (loopHandle !== null) {
              clearImmediate(loopHandle);
              loopHandle = null;
            }
          };

          const measuredLayer = fx.buildRuntimeLayer({
            wrapLibrary: (real) => ({
              ...real,
              openRevision: (input) =>
                real.openRevision(input).pipe(
                  Effect.map((opened) => ({
                    ...opened,
                    readFile: (memberPath) =>
                      opened.readFile(memberPath).pipe(
                        Effect.tap((bytes) =>
                          Effect.sync(() => {
                            serverReadFileCalls += 1;
                            serverBytesRead += bytes.byteLength;
                          }),
                        ),
                      ),
                  })),
                ),
              readRevisionFile: (input) =>
                real.readRevisionFile(input).pipe(
                  Effect.tap((bytes) =>
                    Effect.sync(() => {
                      serverReadFileCalls += 1;
                      serverBytesRead += bytes.byteLength;
                    }),
                  ),
                ),
            }),
            workerConfig: {
              onEvent: (event) => {
                if (event.type === "started") {
                  if (currentOp === "prepareCopy") startLoopCounter("prepare");
                  if (currentOp === "publishCopy") startLoopCounter("publish");
                } else if (event.type === "settled") {
                  stopLoopCounter();
                }
              },
            },
            wrapWorker: (real) => ({
              ...real,
              prepareCopy: (input) => {
                prepareCopyCalls += 1;
                currentOp = "prepareCopy";
                return real.prepareCopy(input).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      stopLoopCounter();
                      currentOp = null;
                    }),
                  ),
                );
              },
              publishCopy: (...args) => {
                publishCopyCalls += 1;
                currentOp = "publishCopy";
                return real.publishCopy(...args).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      stopLoopCounter();
                      currentOp = null;
                    }),
                  ),
                );
              },
              observe: (...args) => {
                observeCalls += 1;
                return real.observe(...args).pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => {
                      if (result.kind === "tree-summary") {
                        observedTreeBytes += result.totalBytes;
                      }
                    }),
                  ),
                );
              },
              dispatch: (job) => {
                if (job.op === "listLeftovers") {
                  listLeftoversCalls += 1;
                }
                return real.dispatch(job);
              },
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            // 512 files totaling ~31.9 MiB (leaving headroom for injected provenance in SKILL.md).
            const chunkSize = 64 * 1024;
            const maxRef = yield* fx.importPackage(library, {
              packageId: "ws-max-r66",
              componentId: "max-r66",
              skillMd: "---\nname: max-r66\ndescription: Max Copy R-66 measurement\n---\n# Max\n",
              supportFiles: Array.from(
                { length: SKILL_MATERIALIZATION_LIMITS.maxFiles - 1 },
                (_, index) => ({
                  path: `data/f-${String(index).padStart(3, "0")}.bin`,
                  bytes: Buffer.alloc(
                    index === 0 ? chunkSize - 8192 : chunkSize,
                    (index % 251) + 1,
                  ),
                  executable: index % 20 === 0,
                }),
              ),
            });

            serverReadFileCalls = 0;
            serverBytesRead = 0;
            prepareCopyCalls = 0;
            publishCopyCalls = 0;
            observeCalls = 0;
            listLeftoversCalls = 0;
            observedTreeBytes = 0;
            prepareLoopTurns = 0;
            publishLoopTurns = 0;

            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "Max-Copy",
              ref: maxRef,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return;
            assert.strictEqual(preview.files.fileCount, SKILL_MATERIALIZATION_LIMITS.maxFiles);
            assert.strictEqual(serverReadFileCalls, 0);
            assert.strictEqual(serverBytesRead, 0);
            assert.strictEqual(prepareCopyCalls, 1);
            assert.strictEqual(publishCopyCalls, 0);
            assert.strictEqual(listLeftoversCalls, 0);
            assert.strictEqual(observeCalls, 0);
            yield* Effect.logInfo(
              `[R-66 preview] files=${preview.files.fileCount} totalBytes=${preview.files.totalBytes} serverReadFileCalls=${serverReadFileCalls} serverBytesRead=${serverBytesRead} workerJobs=${prepareCopyCalls + publishCopyCalls + listLeftoversCalls + observeCalls} prepareCopy=${prepareCopyCalls} prepareLoopTurns=${prepareLoopTurns}`,
            );

            // Reset counters before Apply to measure exact live Apply cost (2-step: exclude + publish).
            serverReadFileCalls = 0;
            serverBytesRead = 0;
            prepareCopyCalls = 0;
            publishCopyCalls = 0;
            observeCalls = 0;
            listLeftoversCalls = 0;
            observedTreeBytes = 0;
            prepareLoopTurns = 0;
            publishLoopTurns = 0;

            const applied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: SkillOperationRequestId.make("req-max-r66"),
            });
            assert.strictEqual(applied.operation.status, "applied");
            assert.strictEqual(serverReadFileCalls, 0);
            assert.strictEqual(serverBytesRead, 0);
            assert.strictEqual(prepareCopyCalls, 1);
            assert.strictEqual(publishCopyCalls, 1);
            // 2-step plan: step 0 observes absent leaf (1 listLeftovers + 1 observe, 0 tree bytes),
            // step 1 observes published tree (1 listLeftovers + 1 observe, 1x tree bytes).
            assert.strictEqual(listLeftoversCalls, 2);
            assert.strictEqual(observeCalls, 2);
            assert.strictEqual(observedTreeBytes, preview.files.totalBytes);
            yield* Effect.logInfo(
              `[R-66 apply] files=${preview.files.fileCount} totalBytes=${preview.files.totalBytes} serverReadFileCalls=${serverReadFileCalls} serverBytesRead=${serverBytesRead} workerJobs=${prepareCopyCalls + publishCopyCalls + listLeftoversCalls + observeCalls} prepareCopy=${prepareCopyCalls} publishCopy=${publishCopyCalls} listLeftovers=${listLeftoversCalls} observeCalls=${observeCalls} observedTreeBytes=${observedTreeBytes} prepareLoopTurns=${prepareLoopTurns} publishLoopTurns=${publishLoopTurns}`,
            );
          }).pipe(Effect.provide(measuredLayer));
        }),
      ),
  );

  it.live(
    "settles moved Copy leaf after publishCopy and before candidate observation to live partial matching fresh startup (R-79 / P2-1)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const leaf = "Moved-After-Publish";
          const parent = fx.path.join(fx.repo, ".agents", "skills");
          const reqLive = SkillOperationRequestId.make("req-r79-p2-1-live");

          const liveLayer = fx.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              publishCopy: (...args) =>
                Effect.tap(real.publishCopy(...args), () =>
                  Effect.sync(() => {
                    NodeFS.renameSync(
                      fx.path.join(parent, leaf),
                      fx.path.join(parent, "Moved-Elsewhere"),
                    );
                  }),
                ),
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r79-moved-leaf",
              componentId: "moved",
              skillMd: "---\nname: moved\ndescription: Moved leaf after publish\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf,
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return;
            assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);

            const applied = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: reqLive,
            });
            assert.strictEqual(applied.receipt, "reserved");
            assert.strictEqual(applied.operation.status, "partial");
            assert.strictEqual(applied.operation.finishDetails?.reason, "postimage-mismatch");
            assert.deepStrictEqual(
              applied.operation.steps.map((step) => step.state),
              ["done", "pending"],
            );
            assert.isFalse(NodeFS.existsSync(fx.path.join(parent, leaf)));
            assert.isTrue(NodeFS.existsSync(fx.path.join(parent, "Moved-Elsewhere", "SKILL.md")));
            const persisted = yield* journal.findByRequest(SESSION.sessionId, reqLive);
            assert.strictEqual(persisted?.status, "partial");
            const claims = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${applied.operation.opId}
            `;
            assert.strictEqual(claims[0]?.count, 0);
          }).pipe(Effect.provide(liveLayer));

          // Compare directly against a fresh runtime's startup classification of the identical cut.
          const fxStartup = yield* createFixture();
          const startupParent = fxStartup.path.join(fxStartup.repo, ".agents", "skills");
          const reqStartup = SkillOperationRequestId.make("req-r79-p2-1-startup");
          const blockFinishLayer = fxStartup.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              publishCopy: (...args) =>
                Effect.tap(real.publishCopy(...args), () =>
                  Effect.sync(() => {
                    NodeFS.renameSync(
                      fxStartup.path.join(startupParent, leaf),
                      fxStartup.path.join(startupParent, "Moved-Elsewhere"),
                    );
                  }),
                ),
            }),
            wrapJournal: (real) => ({
              ...real,
              finish: (opId, status, details) =>
                status === "partial" || status === "repair-required"
                  ? Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: new Error("simulated finish outage for startup comparison"),
                        }),
                      }),
                    )
                  : real.finish(opId, status, details),
            }),
          });
          const pendingOpId = yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();
            const ref = yield* fxStartup.importPackage(library, {
              packageId: "ws-r79-moved-leaf-startup",
              componentId: "moved",
              skillMd: "---\nname: moved\ndescription: Moved leaf after publish\n---\nBody\n",
            });
            const preview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf,
              ref,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return yield* Effect.die("expected ready");
            const err = yield* Effect.flip(
              placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqStartup,
              }),
            );
            assert.strictEqual(err.reason, "storage-error");
            assert.isDefined(err.opId);
            return err.opId!;
          }).pipe(Effect.provide(blockFinishLayer));

          yield* Effect.gen(function* () {
            const executor = yield* Executor.SkillOperationExecutor;
            const report = yield* executor.classifyOnStart();
            assert.deepStrictEqual(report.outcomes, [{ opId: pendingOpId, status: "partial" }]);
          }).pipe(Effect.provide(fxStartup.buildRuntimeLayer()));
        }),
      ),
  );

  it.live(
    "settles rolled-back non-terminal step 0 marker transaction (SQL, defect, interrupt) live to repair-required with zero publish calls (R-79 / P2-2)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          for (const cut of ["sql", "defect", "interrupt"] as const) {
            const fx = yield* createFixture();
            const leaf = `Marker-Rollback-${cut}`;
            const reqId = SkillOperationRequestId.make(`req-r79-marker-${cut}`);
            let markAttempts = 0;
            let liveFinishes = 0;
            let publishCalls = 0;
            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: new Error("injected step-0 marker fail"),
              }),
            });
            const cutLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishCopy: (...args) =>
                  Effect.andThen(
                    Effect.sync(() => {
                      publishCalls += 1;
                    }),
                    real.publishCopy(...args),
                  ),
              }),
              wrapJournal: (real) => ({
                ...real,
                markStepDone: (...args) =>
                  Effect.gen(function* () {
                    markAttempts += 1;
                    yield* real.markStepDone(...args);
                    if (cut === "sql") return yield* sqlErr;
                    if (cut === "defect") return yield* Effect.die(new Error("marker defect"));
                    return yield* Effect.interrupt;
                  }),
                finish: (...args) =>
                  Effect.andThen(
                    Effect.sync(() => {
                      liveFinishes += 1;
                    }),
                    real.finish(...args),
                  ),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              const sql = yield* SqlClient.SqlClient;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: `ws-r79-marker-${cut}`,
                componentId: "mk",
                skillMd: "---\nname: mk\ndescription: Step 0 marker rollback\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf,
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;
              assert.deepStrictEqual(preview.steps, ["ensure-git-exclude", "publish-copy"]);
              const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");
              const excludeBefore = NodeFS.readFileSync(excludePath);

              const settled = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              });
              assert.strictEqual(settled.receipt, "reserved");
              assert.strictEqual(settled.operation.status, "repair-required");
              assert.deepStrictEqual(
                settled.operation.steps.map((step) => step.state),
                ["pending", "pending"],
              );
              assert.strictEqual(markAttempts, 1);
              assert.strictEqual(liveFinishes, 1);
              assert.strictEqual(publishCalls, 0);
              assert.isFalse(excludeBefore.equals(NodeFS.readFileSync(excludePath)));
              assert.isFalse(NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", leaf)));
              const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
              assert.strictEqual(persisted?.status, "repair-required");
              const [claims] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${settled.operation.opId}
              `;
              assert.isAbove(claims?.count ?? 0, 0);

              const replay = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              });
              assert.strictEqual(replay.receipt, "existing");
              assert.strictEqual(replay.operation.opId, settled.operation.opId);
              assert.strictEqual(replay.operation.status, "repair-required");
            }).pipe(Effect.provide(cutLayer));
          }
        }),
      ),
  );

  it.live(
    "re-reads bound receipt after failed settle finish (lost ack returns terminal receipt) and maps codec/defect/interrupt at every receipt read to storage-error(opId) (R-79 / P2-3)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          for (const cut of [
            "lost-ack-sql",
            "lost-ack-defect",
            "lost-ack-interrupt",
            "finish-sql",
            "finish-defect",
            "finish-interrupt",
            "decode-before",
            "read-before-defect",
            "read-before-interrupt",
            "decode-after",
            "read-after-defect",
            "read-after-interrupt",
          ] as const) {
            const fx = yield* createFixture();
            const reqId = SkillOperationRequestId.make(`req-r79-p2-3-${cut}`);
            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({ cause: new Error(`injected ${cut}`) }),
            });
            let recoveryFinishes = 0;
            let readFault = false;
            let reservedId: string | undefined;
            const isBeforeReadFault =
              cut === "decode-before" ||
              cut === "read-before-defect" ||
              cut === "read-before-interrupt";

            const layer = fx.buildRuntimeLayer({
              wrapStore: (real) => ({
                ...real,
                insertCopyPlacement: (draft, receipt) =>
                  Effect.gen(function* () {
                    yield* real.insertCopyPlacement(draft, receipt);
                    if (isBeforeReadFault) {
                      readFault = true;
                    }
                    return yield* sqlErr;
                  }),
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (result) =>
                    Effect.sync(() => {
                      reservedId = result.operation.opId;
                    }),
                  ),
                findByRequest: (...args) =>
                  Effect.suspend(() => {
                    if (!readFault) return real.findByRequest(...args);
                    readFault = false;
                    if (cut === "read-before-defect" || cut === "read-after-defect") {
                      return Effect.die(new Error("read defect"));
                    }
                    if (cut === "read-before-interrupt" || cut === "read-after-interrupt") {
                      return Effect.interrupt;
                    }
                    return Effect.andThen(
                      real.prepareStepReceipt({
                        version: 1,
                        kind: "tree",
                        identity: { dev: "x", ino: "1" },
                        contentModeDigest: "invalid",
                      }),
                      real.findByRequest(...args),
                    );
                  }),
                finish: (id, status, details) =>
                  Effect.suspend(() => {
                    if (status !== "repair-required") return real.finish(id, status, details);
                    recoveryFinishes += 1;
                    if (cut === "finish-sql") return Effect.fail(sqlErr);
                    if (cut === "finish-defect") return Effect.die(new Error("finish defect"));
                    if (cut === "finish-interrupt") return Effect.interrupt;
                    if (cut === "lost-ack-sql") {
                      return Effect.andThen(real.finish(id, status, details), Effect.fail(sqlErr));
                    }
                    if (cut === "lost-ack-defect") {
                      return Effect.andThen(
                        real.finish(id, status, details),
                        Effect.die(new Error("post-commit finish defect")),
                      );
                    }
                    if (cut === "lost-ack-interrupt") {
                      return Effect.andThen(real.finish(id, status, details), Effect.interrupt);
                    }
                    return Effect.tap(real.finish(id, status, details), () =>
                      Effect.sync(() => {
                        readFault = true;
                      }),
                    );
                  }),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              yield* executor.classifyOnStart();

              const ref = yield* fx.importPackage(library, {
                packageId: `ws-r79-p2-3-${cut}`,
                componentId: "p23",
                skillMd: "---\nname: p23\ndescription: R-79 settle read/finish cuts\n---\nBody\n",
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: `P23-${cut}`,
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;

              const apply = placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: reqId,
              });

              if (cut.startsWith("lost-ack-")) {
                const res = yield* apply;
                assert.strictEqual(res.receipt, "reserved");
                assert.strictEqual(res.operation.opId, reservedId);
                assert.strictEqual(res.operation.status, "repair-required");
                assert.strictEqual(recoveryFinishes, 1);
              } else {
                const err = yield* Effect.flip(apply);
                assert.strictEqual(err.reason, "storage-error", cut);
                assert.strictEqual(err.opId, reservedId, cut);
                assert.strictEqual(recoveryFinishes, isBeforeReadFault ? 0 : 1, cut);
                const persisted = yield* journal.findByRequest(SESSION.sessionId, reqId);
                const expectedRowStatus =
                  cut === "decode-after" ||
                  cut === "read-after-defect" ||
                  cut === "read-after-interrupt"
                    ? "repair-required"
                    : "pending";
                assert.strictEqual(persisted?.status, expectedRowStatus, cut);
              }
            }).pipe(Effect.provide(layer));
          }
        }),
      ),
  );
});

describe("SkillPlacements (C4 Copy update)", () => {
  const listUndoRootEntries = (baseDir: string): ReadonlyArray<string> => {
    const undoRoot = `${baseDir}/userdata/library/undo/v1`;
    if (!NodeFS.existsSync(undoRoot)) {
      return [];
    }
    return NodeFS.readdirSync(undoRoot);
  };

  it.live(
    "updates owned Copies across environment, registered Git (3-step and 4-step), and T3 worktree, short-circuits already-current without a review, and saves verifiable preimage archives",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const wtPath = fx.path.join(fx.root, "wt-update");
          runGit(fx.repo, "worktree", "add", "-q", "-b", "wt-update-branch", wtPath);
          const wtGitDir = runGit(wtPath, "rev-parse", "--path-format=absolute", "--git-dir");
          NodeFS.writeFileSync(fx.path.join(wtGitDir, T3_WORKTREE_MARKER), "t3\n");
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents", "skills"), {
            recursive: true,
          });
          fx.rows.threads.set(THREAD_1, fx.makeThread(wtPath, PROJECT_1));

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-upd-kit",
              componentId: "review",
              skillMd: "---\nname: review\ndescription: Version 1\n---\nBody v1\n",
              supportFiles: [
                { path: "bin/run.sh", bytes: "#!/bin/sh\necho v1\n", executable: true },
              ],
            });
            const refV2 = yield* fx.importPackage(library, {
              packageId: "ws-upd-kit",
              componentId: "review",
              skillMd: "---\nname: review\ndescription: Version 2\n---\nBody v2\n",
              supportFiles: [
                { path: "bin/run.sh", bytes: "#!/bin/sh\necho v2\n", executable: true },
                { path: "notes/changelog.txt", bytes: "updated to v2\n" },
              ],
            });
            const refV3 = yield* fx.importPackage(library, {
              packageId: "ws-upd-kit",
              componentId: "review",
              skillMd: "---\nname: review\ndescription: Version 3\n---\nBody v3\n",
            });

            const installInto = Effect.fn(function* (
              destination: Target.SkillMutationDestination,
              leaf: string,
              reqSuffix: string,
            ) {
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination,
                leaf,
                ref: refV1,
              });
              assert.strictEqual(p.status, "ready");
              if (p.status !== "ready") throw new Error("install preview failed");
              const res = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`upd-inst-${reqSuffix}`),
              });
              assert.strictEqual(res.operation.status, "applied");
              const found = yield* store.findPlacementByLastOperationId(res.operation.opId);
              assert.isTrue(Option.isSome(found));
              return Option.getOrThrow(found);
            });

            const envRow = yield* installInto({ kind: "environment" }, "UpdEnv", "env");
            const regRow = yield* installInto(
              { kind: "registered", projectId: PROJECT_1 },
              "UpdReg",
              "reg",
            );
            const wtRow = yield* installInto(
              { kind: "checkout", projectId: PROJECT_1, threadId: THREAD_1 },
              "UpdWt",
              "wt",
            );

            // Already-current target short-circuits without issuing a review token.
            const alreadyCurrent = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: regRow.placement.placementId,
              ref: refV1,
            });
            assert.strictEqual(alreadyCurrent.status, "unchanged");
            if (alreadyCurrent.status === "unchanged") {
              assert.strictEqual(alreadyCurrent.reason, "already-current");
              assert.isTrue(alreadyCurrent.guidance.length > 0);
              assert.notProperty(alreadyCurrent, "reviewId");
            }

            // 1. Registered Git 3-step update (exclude block already present from install).
            const regPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: regRow.placement.placementId,
              ref: refV2,
            });
            assert.strictEqual(regPreview.status, "ready");
            if (regPreview.status !== "ready") return;
            assert.strictEqual(regPreview.classification, "unchanged");
            assert.deepStrictEqual(regPreview.wirePreview.action, { kind: "update", mode: "copy" });
            const updatedTarget = regPreview.wirePreview.targets[0]!;
            assert.strictEqual(
              updatedTarget.before.treeFingerprint,
              regPreview.beforeTree.descriptorDigest,
            );
            assert.strictEqual(
              updatedTarget.after.treeFingerprint,
              regPreview.provenance.descriptorDigest,
            );
            assert.notStrictEqual(
              updatedTarget.before.treeFingerprint,
              updatedTarget.after.treeFingerprint,
            );
            assert.deepStrictEqual(regPreview.steps, [
              "quarantine-copy",
              "publish-copy",
              "discard-quarantine",
            ]);

            const regApplied = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: regPreview.reviewId,
              requestId: SkillOperationRequestId.make("upd-reg-v2"),
            });
            assert.strictEqual(regApplied.receipt, "reserved");
            assert.strictEqual(regApplied.operation.kind, "update");
            assert.strictEqual(regApplied.operation.status, "applied");
            assert.strictEqual(regApplied.operation.preimageRef, regApplied.operation.opId);
            assert.isAbove(regApplied.operation.reservedBytes, 0);
            assert.deepStrictEqual(
              regApplied.operation.steps.map((s) => ({
                state: s.state,
                receiptKind: s.receipt?.kind ?? null,
                hasArchive: s.undo?.format === "tree-archive-v1",
              })),
              [
                { state: "done", receiptKind: "tree", hasArchive: true },
                { state: "done", receiptKind: "tree", hasArchive: false },
                { state: "done", receiptKind: "absent", hasArchive: false },
              ],
            );

            const regLeafPath = fx.path.join(fx.repo, ".agents", "skills", "UpdReg");
            assert.strictEqual(
              NodeFS.readFileSync(fx.path.join(regLeafPath, "notes/changelog.txt"), "utf8"),
              "updated to v2\n",
            );
            const verifiedProv = verifyCopyProvenance(readTreeFilesForProvenance(regLeafPath));
            assert.strictEqual(verifiedProv.kind, "verified");
            if (verifiedProv.kind === "verified") {
              assert.strictEqual(verifiedProv.provenance.revisionId, refV2.revisionId);
            }
            assert.isFalse(runGit(fx.repo, "status", "--porcelain").includes(".t3-skill-"));
            assert.deepStrictEqual(
              NodeFS.readdirSync(fx.repo).filter((name) => name.startsWith(".t3-skill-")),
              [],
            );

            const regAfterV2 = yield* store.findPlacementById(regRow.placement.placementId);
            assert.isTrue(Option.isSome(regAfterV2));
            const regAfterV2Val = Option.getOrThrow(regAfterV2);
            assert.strictEqual(regAfterV2Val.placement.rowVersion, 2);
            assert.strictEqual(regAfterV2Val.placement.revisionId, refV2.revisionId);
            assert.strictEqual(regAfterV2Val.placement.lastOperationId, regApplied.operation.opId);

            // Verify saved preimage archive off the server loop.
            const located = yield* journal.locateUndo(
              regApplied.operation.opId,
              "filesystem",
              "undo",
            );
            assert.strictEqual(located.locators.length, 3);
            assert.isNotNull(located.locators[0]);
            assert.isNull(located.locators[1]);
            assert.isNull(located.locators[2]);
            const verifiedArchive = yield* worker.verifyArchive(located.locators[0]!);
            assert.strictEqual(verifiedArchive.ok, true);
            if (verifiedArchive.ok) {
              assert.strictEqual(verifiedArchive.sha256, located.locators[0]!.sha256);
              assert.strictEqual(verifiedArchive.byteLength, located.locators[0]!.byteLength);
              assert.strictEqual(verifiedArchive.fileCount, 2);
            }

            // 2. Remove exclude block -> 4-step registered Git update restores it.
            const commonGitDir = runGit(
              fx.repo,
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            );
            NodeFS.writeFileSync(fx.path.join(commonGitDir, "info", "exclude"), "# cleared\n");
            const regV3Preview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: regRow.placement.placementId,
              ref: refV3,
            });
            assert.strictEqual(regV3Preview.status, "ready");
            if (regV3Preview.status !== "ready") return;
            assert.deepStrictEqual(regV3Preview.steps, [
              "ensure-git-exclude",
              "quarantine-copy",
              "publish-copy",
              "discard-quarantine",
            ]);
            const regV3Applied = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: regV3Preview.reviewId,
              requestId: SkillOperationRequestId.make("upd-reg-v3"),
            });
            assert.strictEqual(regV3Applied.operation.status, "applied");
            assert.strictEqual(
              Option.getOrUndefined(yield* store.findPlacementById(regRow.placement.placementId))
                ?.placement.rowVersion,
              3,
            );
            assert.isFalse(runGit(fx.repo, "status", "--porcelain").includes(".t3-skill-"));
            assert.deepStrictEqual(
              NodeFS.readdirSync(fx.repo).filter((name) => name.startsWith(".t3-skill-")),
              [],
            );

            // 3. Environment Copy update and Worktree Copy update.
            for (const [label, row, leafDir] of [
              ["env", envRow, fx.path.join(fx.home, ".agents", "skills", "UpdEnv")],
              ["wt", wtRow, fx.path.join(wtPath, ".agents", "skills", "UpdWt")],
            ] as const) {
              const p = yield* placements.previewCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: row.placement.placementId,
                ref: refV2,
              });
              assert.strictEqual(p.status, "ready", label);
              if (p.status !== "ready") return;
              assert.deepStrictEqual(p.steps, [
                "quarantine-copy",
                "publish-copy",
                "discard-quarantine",
              ]);
              const applied = yield* placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`upd-${label}-v2`),
              });
              assert.strictEqual(applied.operation.status, "applied", label);
              assert.strictEqual(
                NodeFS.readFileSync(fx.path.join(leafDir, "notes/changelog.txt"), "utf8"),
                "updated to v2\n",
              );
              const updatedRow = Option.getOrUndefined(
                yield* store.findPlacementById(row.placement.placementId),
              );
              assert.strictEqual(updatedRow?.placement.rowVersion, 2);
            }
            assert.isFalse(runGit(wtPath, "status", "--porcelain").includes(".t3-skill-"));
            assert.deepStrictEqual(
              NodeFS.readdirSync(wtPath).filter((name) => name.startsWith(".t3-skill-")),
              [],
            );
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "refuses local edits by default, allows explicit exact-preimage overwrite, rejects edit after Preview, preserves replacement with identical provenance, enforces protected ancestor and optional sourceWitness",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const sourceLayer = fx.buildSourceRuntimeLayer();
          let savedRefV2!: {
            readonly packageId: LibraryPackageId;
            readonly revisionId: LibraryRevisionId;
            readonly componentId: LibraryComponentId;
          };

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            const inventory = yield* SkillInventory.SkillInventory;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-upd-guards",
              componentId: "guard",
              skillMd: "---\nname: guard\ndescription: Guard v1\n---\nInitial\n",
            });
            const refV2 = yield* fx.importPackage(library, {
              packageId: "ws-upd-guards",
              componentId: "guard",
              skillMd: "---\nname: guard\ndescription: Guard v2\n---\nUpdated\n",
            });
            savedRefV2 = refV2;

            const installPreview = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "GuardSkill",
              ref: refV1,
            });
            assert.strictEqual(installPreview.status, "ready");
            if (installPreview.status !== "ready") return;
            const installRes = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: installPreview.reviewId,
              requestId: SkillOperationRequestId.make("upd-guard-inst"),
            });
            assert.strictEqual(installRes.operation.status, "applied");
            const allRows = yield* store.listPlacementsByProject(PROJECT_1);
            const placementId = allRows[0]!.placement.placementId;
            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "GuardSkill");

            // Optional sourceWitness: matching witness succeeds and binds inventory generation;
            // invalidating the generation expires the review before Apply.
            const page1 = yield* inventory.listInventory(
              { target: { kind: "project", projectId: PROJECT_1 }, refresh: true },
              SESSION,
            );
            const matchingRow = page1.rows.find((row) => row.name === "guard");
            assert.isDefined(matchingRow);
            const matchingWitness = {
              snapshotId: page1.snapshotId,
              copyId: matchingRow!.copyId,
              aliasId: matchingRow!.aliases[0]!.aliasId,
            };
            const wrongCheckout = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              sourceWitness: { ...matchingWitness, checkoutIntent: { kind: "environment" } },
            });
            assert.strictEqual(wrongCheckout.status, "refused");
            const witnessedPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              sourceWitness: {
                ...matchingWitness,
                checkoutIntent: { kind: "registered", projectId: PROJECT_1 },
              },
            });
            assert.strictEqual(witnessedPreview.status, "ready", JSON.stringify(witnessedPreview));
            const legacyWitnessPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              sourceWitness: matchingWitness,
            });
            assert.strictEqual(
              legacyWitnessPreview.status,
              "ready",
              JSON.stringify(legacyWitnessPreview),
            );
            // End the session's inventory generation -> Apply refuses generation-ended.
            yield* inventory.releaseSession(SESSION.sessionId);
            const witnessedPreviews = [witnessedPreview, legacyWitnessPreview];
            for (const [index, preview] of witnessedPreviews.entries()) {
              if (preview.status !== "ready") throw new Error("Expected witnessed Update review");
              const genErr = yield* Effect.flip(
                placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: SkillOperationRequestId.make(`upd-guard-gen-ended-${index}`),
                }),
              );
              assert.strictEqual(genErr.reason, "generation-ended");
            }

            // Mismatched sourceWitness (different leaf in same checkout) -> refused.
            const otherLeafDir = fx.path.join(fx.repo, ".agents", "skills", "OtherSkill");
            NodeFS.mkdirSync(otherLeafDir, { recursive: true });
            NodeFS.writeFileSync(
              fx.path.join(otherLeafDir, "SKILL.md"),
              "---\nname: other\ndescription: Other skill\n---\nOther\n",
            );
            const page2 = yield* inventory.listInventory(
              { target: { kind: "project", projectId: PROJECT_1 }, refresh: true },
              SESSION,
            );
            const otherRow = page2.rows.find((row) => row.name === "other");
            assert.isDefined(otherRow);
            const mismatchPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              sourceWitness: {
                snapshotId: page2.snapshotId,
                copyId: otherRow!.copyId,
                aliasId: otherRow!.aliases[0]!.aliasId,
              },
            });
            assert.strictEqual(mismatchPreview.status, "refused");
            if (mismatchPreview.status === "refused") {
              assert.strictEqual(mismatchPreview.reason, "target-conflict");
            }
            NodeFS.rmSync(otherLeafDir, { recursive: true, force: true });

            // Local edit refused by default.
            NodeFS.writeFileSync(fx.path.join(leafDir, "local-note."), "user edit 1\n");
            const refusedEdit = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
            });
            assert.strictEqual(refusedEdit.status, "refused");
            if (refusedEdit.status === "refused") {
              assert.strictEqual(refusedEdit.reason, "changed-copy");
              assert.strictEqual(refusedEdit.classification, "edited");
              assert.isTrue((refusedEdit.guidance ?? "").length > 0);
            }

            // Explicit overwriteEdited previews exact edited tree; editing again after Preview fails Apply with "changed" before reserve.
            const editedPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(editedPreview.status, "ready");
            if (editedPreview.status !== "ready") return;
            assert.strictEqual(editedPreview.classification, "edited");
            const reviewedEdit = editedPreview.wirePreview.targets[0]!.before;
            assert.strictEqual(
              reviewedEdit.treeFingerprint,
              editedPreview.beforeTree.rawFingerprint,
            );
            assert.isUndefined(reviewedEdit.files);

            NodeFS.writeFileSync(fx.path.join(leafDir, "local-note."), "user edit 2\n");
            const editAfterPreviewReq = SkillOperationRequestId.make("upd-edit-after-preview");
            const editAfterPreviewErr = yield* Effect.flip(
              placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: editedPreview.reviewId,
                requestId: editAfterPreviewReq,
              }),
            );
            assert.strictEqual(editAfterPreviewErr.reason, "changed");
            assert.isUndefined(
              yield* journal.findByRequest(SESSION.sessionId, editAfterPreviewReq),
            );
            assert.deepStrictEqual(
              listUndoRootEntries(fx.baseDir).filter((name) => name.startsWith(".staging-")),
              [],
            );

            // Fresh review of exact edited tree succeeds and archives the edited bytes.
            const editedPreview2 = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(editedPreview2.status, "ready");
            if (editedPreview2.status !== "ready") return;
            assert.notStrictEqual(
              editedPreview2.wirePreview.targets[0]!.before.treeFingerprint,
              reviewedEdit.treeFingerprint,
            );
            const editedApplied = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: editedPreview2.reviewId,
              requestId: SkillOperationRequestId.make("upd-overwrite-edited-ok"),
            });
            assert.strictEqual(editedApplied.operation.status, "applied");
            const editedLocated = yield* journal.locateUndo(
              editedApplied.operation.opId,
              "filesystem",
              "undo",
            );
            const editedVerified = yield* worker.verifyArchive(editedLocated.locators[0]!);
            assert.strictEqual(editedVerified.ok, true);
            if (editedVerified.ok) {
              assert.strictEqual(editedVerified.sha256, editedLocated.locators[0]!.sha256);
              assert.strictEqual(editedVerified.fileCount, 2);
            }

            // Replacement carrying identical provenance (new inode with byte-for-byte copy) is refused & kept even with overwriteEdited: true!
            const cloneDir = fx.path.join(fx.root, "identical-replacement");
            NodeFS.cpSync(leafDir, cloneDir, { recursive: true });
            const replacementIno = NodeFS.lstatSync(cloneDir).ino;
            NodeFS.rmSync(leafDir, { recursive: true, force: true });
            NodeFS.renameSync(cloneDir, leafDir);
            assert.strictEqual(NodeFS.lstatSync(leafDir).ino, replacementIno);
            assert.strictEqual(
              verifyCopyProvenance(readTreeFilesForProvenance(leafDir)).kind,
              "verified",
            );

            for (const overwriteEdited of [false, true]) {
              const repPreview = yield* placements.previewCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                placementId,
                ref: refV1,
                overwriteEdited,
              });
              assert.strictEqual(repPreview.status, "refused");
              if (repPreview.status === "refused") {
                assert.strictEqual(repPreview.reason, "target-conflict");
                assert.strictEqual(repPreview.classification, "replaced");
              }
            }
            // Replacement is untouched on disk!
            assert.strictEqual(NodeFS.lstatSync(leafDir).ino, replacementIno);

            // Absent leaf refused as target-unavailable.
            NodeFS.rmSync(leafDir, { recursive: true, force: true });
            const absentPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV1,
            });
            assert.strictEqual(absentPreview.status, "refused");
            if (absentPreview.status === "refused") {
              assert.strictEqual(absentPreview.reason, "target-unavailable");
              assert.strictEqual(absentPreview.classification, "absent");
            }

            // Unknown placementId refused as placement-unavailable.
            const unknownPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: SkillPlacementId.make("ffffffffffffffffffffffffffffffff"),
              ref: refV1,
            });
            assert.strictEqual(unknownPreview.status, "refused");
            if (unknownPreview.status === "refused") {
              assert.strictEqual(unknownPreview.reason, "placement-unavailable");
              assert.strictEqual(unknownPreview.classification, "not-ours");
            }
          }).pipe(Effect.provide(sourceLayer));

          // Protected ancestor: install a Copy into a repo, then run with stateDir as an ancestor of that repo.
          const protectedBaseDir = fx.path.join(fx.root, "protected-base");
          const protectedRepo = fx.path.join(protectedBaseDir, "userdata", "nested-repo");
          initGitRepo(protectedRepo);
          yield* fx.fs.makeDirectory(fx.path.join(protectedRepo, ".agents", "skills"), {
            recursive: true,
          });
          fx.rows.projects.set(PROJECT_2, {
            ...fx.rows.projects.get(PROJECT_1)!,
            projectId: PROJECT_2,
            title: "Project Under Protected Ancestor",
            workspaceRoot: protectedRepo,
          });
          let protectedPlacementId!: SkillPlacementId;
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();
            const p = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_2 },
              leaf: "ProtectedLeaf",
              ref: savedRefV2,
            });
            assert.strictEqual(p.status, "ready");
            if (p.status !== "ready") return;
            const res = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p.reviewId,
              requestId: SkillOperationRequestId.make("upd-protected-inst"),
            });
            assert.strictEqual(res.operation.status, "applied");
            protectedPlacementId = (yield* store.listPlacementsByProject(PROJECT_2))[0]!.placement
              .placementId;
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));

          const protectedLayer = fx.buildRuntimeLayer({ baseDirOverride: protectedBaseDir });
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();
            const protectedPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: protectedPlacementId,
              ref: savedRefV2,
            });
            assert.strictEqual(protectedPreview.status, "refused");
            if (protectedPreview.status === "refused") {
              assert.strictEqual(protectedPreview.reason, "protected");
              assert.isTrue((protectedPreview.guidance ?? "").length > 0);
            }
          }).pipe(Effect.provide(protectedLayer));
        }),
      ),
  );

  it.live(
    "refuses over-cap preimage at Preview and mid-walk, folded sibling collision, exhausted quota, and capture worker errors before reserve without leaving staging files or rows",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let installedId!: SkillPlacementId;
          let savedRefV2!: {
            readonly packageId: LibraryPackageId;
            readonly revisionId: LibraryRevisionId;
            readonly componentId: LibraryComponentId;
          };

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-upd-caps",
              componentId: "cap",
              skillMd: "---\nname: cap\ndescription: Cap v1\n---\nInitial\n",
            });
            const refV2 = yield* fx.importPackage(library, {
              packageId: "ws-upd-caps",
              componentId: "cap",
              skillMd: "---\nname: cap\ndescription: Cap v2\n---\nUpdated\n",
            });
            savedRefV2 = refV2;

            const instP = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "CapSkill",
              ref: refV1,
            });
            assert.strictEqual(instP.status, "ready");
            if (instP.status !== "ready") return;
            yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: instP.reviewId,
              requestId: SkillOperationRequestId.make("cap-inst"),
            });
            const placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
              .placementId;
            installedId = placementId;
            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "CapSkill");

            // 1. Over-cap at Preview (>16 MiB via three 6 MiB files).
            const sixMib = Buffer.alloc(6 * 1024 * 1024, 0x41);
            NodeFS.writeFileSync(fx.path.join(leafDir, "a.bin"), sixMib);
            NodeFS.writeFileSync(fx.path.join(leafDir, "b.bin"), sixMib);
            NodeFS.writeFileSync(fx.path.join(leafDir, "c.bin"), sixMib);
            const overCapPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(overCapPreview.status, "refused");
            if (overCapPreview.status === "refused") {
              assert.strictEqual(overCapPreview.reason, "preimage-too-large");
              assert.isTrue((overCapPreview.guidance ?? "").includes("16 MiB"));
            }
            NodeFS.rmSync(fx.path.join(leafDir, "a.bin"));
            NodeFS.rmSync(fx.path.join(leafDir, "b.bin"));
            NodeFS.rmSync(fx.path.join(leafDir, "c.bin"));

            // 2. Over-cap stopped DURING real captureTree walk inside seal (passes Preview lower bound, fails archive cap).
            const eightMib = Buffer.alloc(8 * 1024 * 1024, 0x42);
            const almostEightMib = Buffer.alloc(8 * 1024 * 1024 - 2200, 0x43);
            NodeFS.writeFileSync(fx.path.join(leafDir, "p1.bin"), eightMib);
            NodeFS.writeFileSync(fx.path.join(leafDir, "p2.bin"), almostEightMib);
            const deepDir = fx.path.join(leafDir, "deep", "nested");
            NodeFS.mkdirSync(deepDir, { recursive: true });
            const longPrefix = "x".repeat(100);
            for (let index = 0; index < 40; index += 1) {
              NodeFS.writeFileSync(fx.path.join(deepDir, `${longPrefix}-${index}.txt`), "");
            }
            const midWalkPreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(midWalkPreview.status, "ready");
            if (midWalkPreview.status === "ready") {
              const req = SkillOperationRequestId.make("cap-mid-walk-too-large");
              const err = yield* Effect.flip(
                placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: midWalkPreview.reviewId,
                  requestId: req,
                }),
              );
              assert.strictEqual(err.reason, "preimage-too-large");
              assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
              assert.deepStrictEqual(
                listUndoRootEntries(fx.baseDir).filter((name) => name.startsWith(".staging-")),
                [],
              );
            }
            NodeFS.rmSync(fx.path.join(leafDir, "p1.bin"));
            NodeFS.rmSync(fx.path.join(leafDir, "p2.bin"));
            NodeFS.rmSync(fx.path.join(leafDir, "deep"), { recursive: true, force: true });

            // 3. Folded sibling-name collision ("1.txt" vs "\u2460.txt") -> real worker returns not-reproducible.
            NodeFS.writeFileSync(fx.path.join(leafDir, "1.txt"), "ascii one\n");
            NodeFS.writeFileSync(fx.path.join(leafDir, "\u2460.txt"), "circled one\n");
            const collidePreview = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(collidePreview.status, "ready");
            if (collidePreview.status === "ready") {
              const req = SkillOperationRequestId.make("cap-not-reproducible");
              const err = yield* Effect.flip(
                placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: collidePreview.reviewId,
                  requestId: req,
                }),
              );
              assert.strictEqual(err.reason, "not-reproducible");
              assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
              assert.deepStrictEqual(
                listUndoRootEntries(fx.baseDir).filter((name) => name.startsWith(".staging-")),
                [],
              );
            }
            NodeFS.rmSync(fx.path.join(leafDir, "1.txt"));
            NodeFS.rmSync(fx.path.join(leafDir, "\u2460.txt"));
          }).pipe(Effect.provide(fx.defaultLayer));

          // 4. Worker captureTree error with fileMayRemain: true -> plain slot.abort() cleans staging file and refuses placement-unavailable.
          let injectedCaptureIo = false;
          const workerErrLayer = fx.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              captureTree: (proof, destination, opts) => {
                if (!injectedCaptureIo) {
                  injectedCaptureIo = true;
                  NodeFS.writeFileSync(
                    fx.path.join(destination.directory.path, destination.fileName),
                    "partial-orphan",
                  );
                  return Effect.fail(
                    new Worker.SkillMutationWorkerError({ reason: "io", fileMayRemain: true }),
                  );
                }
                return real.captureTree(proof, destination, opts);
              },
            }),
          });
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            yield* executor.classifyOnStart();
            const p = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: installedId,
              ref: savedRefV2,
            });
            assert.strictEqual(p.status, "ready");
            if (p.status !== "ready") return;
            const req = SkillOperationRequestId.make("cap-worker-io");
            const err = yield* Effect.flip(
              placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: req,
              }),
            );
            assert.strictEqual(err.reason, "placement-unavailable");
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
            const undoDir = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
            assert.deepStrictEqual(
              NodeFS.existsSync(undoDir)
                ? NodeFS.readdirSync(undoDir).filter((name) => name.startsWith(".staging-"))
                : [],
              [],
            );
          }).pipe(Effect.provide(workerErrLayer));

          // 5. Quota exhausted (248 MiB pinned in repair-required rows) -> undo-capacity before reserve.
          const quotaLayer = fx.buildRuntimeLayer();
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            // Seed 16 non-evictable repair-required rows totaling 248 MiB (15 * 16 MiB + 8 MiB).
            const now = yield* Clock.currentTimeMillis;
            for (let index = 0; index < 16; index += 1) {
              const opId = `${index.toString(16).padStart(2, "0")}${"a".repeat(30)}`;
              const reservedBytes = index < 15 ? 16 * 1024 * 1024 : 8 * 1024 * 1024;
              yield* sql`
                INSERT INTO skill_operations (
                  op_id, issuer_session_id, request_id, target_identity, operation_kind,
                  schema_version, status, precondition_digest, plan_json, preimage_ref,
                  reserved_bytes, created_at, finished_at, project_id
                ) VALUES (
                  ${opId}, ${SESSION.sessionId}, ${`quota-seed-${index}`},
                  ${`skill:v1:quota-seed-${index}`}, 'update', 1, 'repair-required',
                  ${"b".repeat(64)}, '{}', ${opId}, ${reservedBytes}, ${now}, ${now}, ${null}
                )
              `;
            }

            const p = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: installedId,
              ref: savedRefV2,
            });
            assert.strictEqual(p.status, "ready");
            if (p.status !== "ready") return;
            const req = SkillOperationRequestId.make("cap-quota-exhausted");
            const err = yield* Effect.flip(
              placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: req,
              }),
            );
            assert.strictEqual(err.reason, "undo-capacity");
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
            const undoDir = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
            assert.deepStrictEqual(
              NodeFS.existsSync(undoDir)
                ? NodeFS.readdirSync(undoDir).filter((name) => name.startsWith(".staging-"))
                : [],
              [],
            );
          }).pipe(Effect.provide(quotaLayer));
        }),
      ),
  );

  it.live(
    "settles Update crash cuts across exclude, quarantine, publish, mid-discard and final commit across fresh restarts without calling restore in forward (R-79)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const cuts = [
            "after-exclude-marker-healthy",
            "after-exclude-marker-corrupt-archive",
            "after-quarantine-before-marker",
            "after-quarantine-marker-publish-fails",
            "after-publish-before-marker",
            "mid-discard-partial-quarantine",
            "final-commit-rollback-after-discard",
          ] as const;

          for (const cut of cuts) {
            const fx = yield* createFixture();
            let placementId!: SkillPlacementId;
            let refV2!: {
              readonly packageId: LibraryPackageId;
              readonly revisionId: LibraryRevisionId;
              readonly componentId: LibraryComponentId;
            };

            // Setup: install v1 and clear exclude block so every cut exercises the full 4-step plan.
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: `ws-cut-${cut}`,
                componentId: "cut",
                skillMd: "---\nname: cut\ndescription: Cut v1\n---\nBody v1\n",
                supportFiles: [
                  { path: "a.txt", bytes: "alpha\n" },
                  { path: "b.txt", bytes: "beta\n" },
                ],
              });
              refV2 = yield* fx.importPackage(library, {
                packageId: `ws-cut-${cut}`,
                componentId: "cut",
                skillMd: "---\nname: cut\ndescription: Cut v2\n---\nBody v2\n",
              });
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "CutSkill",
                ref: refV1,
              });
              assert.strictEqual(p.status, "ready", cut);
              if (p.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`cut-inst-${cut}`),
              });
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
              const commonGitDir = runGit(
                fx.repo,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
              );
              NodeFS.writeFileSync(fx.path.join(commonGitDir, "info", "exclude"), "# cleared\n");
            }).pipe(Effect.provide(fx.defaultLayer));

            let restoreCalls = 0;
            let updateOpId: string | null = null;
            const cutReqId = SkillOperationRequestId.make(`cut-upd-${cut}`);
            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: new Error(`injected-${cut}`),
                message: `injected-${cut}`,
              }),
            });

            // Run Update with injected crash/fault at the target cut (simulate hard crash by blocking live finish when testing restart).
            const simulateRestart =
              cut === "after-exclude-marker-healthy" ||
              cut === "after-exclude-marker-corrupt-archive" ||
              cut === "after-quarantine-before-marker" ||
              cut === "after-publish-before-marker" ||
              cut === "mid-discard-partial-quarantine" ||
              cut === "final-commit-rollback-after-discard";

            let sawMidDiscardWorkerExit = false;
            const workerEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillMutationWorkerMain.ts"),
            ).href;
            const nativeEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillTreeNative.ts"),
            ).href;
            const faultLayer = fx.buildRuntimeLayer({
              ...(cut === "mid-discard-partial-quarantine"
                ? {
                    workerConfig: {
                      launch: () => ({
                        command: process.execPath,
                        args: [
                          "--input-type=module",
                          "-e",
                          `import { runSkillMutationWorker } from ${JSON.stringify(workerEntry)};
import { openSkillTreeNative } from ${JSON.stringify(nativeEntry)};
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    return {
      ...library,
      native: {
        ...library.native,
        unlink: (dirFd, name, kind) => {
          library.native.unlink(dirFd, name, kind);
          if (name === "a.txt") {
            process.exit(1);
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
                      onEvent: (event) => {
                        if (event.type === "exit") {
                          sawMidDiscardWorkerExit = true;
                        }
                      },
                    },
                  }
                : {}),
              wrapWorker: (real) => ({
                ...real,
                restore: (...args) => {
                  restoreCalls += 1;
                  return real.restore(...args);
                },
                quarantine: (...args) => {
                  if (
                    cut === "after-exclude-marker-healthy" ||
                    cut === "after-exclude-marker-corrupt-archive"
                  ) {
                    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                  }
                  return real.quarantine(...args);
                },
                publishCopy: (...args) => {
                  if (cut === "after-quarantine-marker-publish-fails") {
                    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                  }
                  return real.publishCopy(...args);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      updateOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) => {
                  if (cut === "after-quarantine-before-marker" && ordinal === 1) {
                    return Effect.fail(sqlErr);
                  }
                  if (cut === "after-publish-before-marker" && ordinal === 2) {
                    return Effect.fail(sqlErr);
                  }
                  return real.markStepDone(opId, ordinal, receipt);
                },
                finish: (opId, status, details) => {
                  if (simulateRestart && opId === updateOpId && status !== "applied") {
                    // Simulate process crash before live settlement persists finish so fresh startup classifies it.
                    return Effect.fail(sqlErr);
                  }
                  return real.finish(opId, status, details);
                },
              }),
              wrapStore: (real) => ({
                ...real,
                updateCopyPlacementCas: (...args) => {
                  if (cut === "final-commit-rollback-after-discard") {
                    return Effect.fail(sqlErr);
                  }
                  return real.updateCopyPlacementCas(...args);
                },
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const preview = yield* placements.previewCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                placementId,
                ref: refV2,
              });
              assert.strictEqual(preview.status, "ready", cut);
              if (preview.status !== "ready") return;
              const res = yield* Effect.result(
                placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: cutReqId,
                }),
              );
              if (cut === "after-quarantine-marker-publish-fails") {
                assert.strictEqual(res._tag, "Success", cut);
                if (res._tag === "Success") {
                  assert.strictEqual(res.success.operation.status, "repair-required", cut);
                }
              }
            }).pipe(Effect.provide(faultLayer));

            // R-79: forward NEVER calls worker.restore!
            assert.strictEqual(restoreCalls, 0, cut);
            assert.isNotNull(updateOpId, cut);

            if (cut === "after-exclude-marker-corrupt-archive") {
              const archivePath = fx.path.join(
                fx.baseDir,
                "userdata",
                "library",
                "undo",
                "v1",
                updateOpId!,
                "1.bin",
              );
              const bytes = NodeFS.readFileSync(archivePath);
              bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
              NodeFS.writeFileSync(archivePath, bytes);
            }

            // Fresh restart: classifyOnStart settles the pending row cleanly.
            yield* Effect.gen(function* () {
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              const store = yield* SkillPlacementStore;
              const worker = yield* Worker.SkillMutationWorker;
              const sql = yield* SqlClient.SqlClient;
              yield* executor.classifyOnStart();

              const persisted = yield* journal.findByRequest(SESSION.sessionId, cutReqId);
              assert.isNotNull(persisted, cut);
              const expectedStatus =
                cut === "after-exclude-marker-healthy" ? "partial" : "repair-required";
              assert.strictEqual(persisted!.status, expectedStatus, cut);

              const expectedStepStates =
                cut === "after-exclude-marker-healthy" ||
                cut === "after-exclude-marker-corrupt-archive" ||
                cut === "after-quarantine-before-marker"
                  ? ["done", "pending", "pending", "pending"]
                  : cut === "after-quarantine-marker-publish-fails" ||
                      cut === "after-publish-before-marker"
                    ? ["done", "done", "pending", "pending"]
                    : ["done", "done", "done", "pending"];
              assert.deepStrictEqual(
                persisted!.steps.map((step) => step.state),
                expectedStepStates,
                cut,
              );

              const [claimRow] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${persisted!.opId}
              `;
              if (expectedStatus === "partial") {
                assert.strictEqual(claimRow?.count ?? 0, 0, cut);
              } else {
                assert.isAbove(claimRow?.count ?? 0, 0, cut);
              }

              // Placement row must NOT have advanced on any cut.
              const placement = Option.getOrUndefined(yield* store.findPlacementById(placementId));
              assert.strictEqual(placement?.placement.rowVersion, 1, cut);

              const leafDir = fx.path.join(fx.repo, ".agents", "skills", "CutSkill");
              const slotDir = fx.path.join(fx.repo, `.t3-skill-quarantine-${updateOpId}`);
              const stageDir = fx.path.join(fx.repo, `.t3-skill-stage-${updateOpId}`);
              assert.isFalse(NodeFS.existsSync(stageDir), cut);

              if (
                cut === "after-exclude-marker-healthy" ||
                cut === "after-exclude-marker-corrupt-archive"
              ) {
                assert.isTrue(NodeFS.existsSync(fx.path.join(leafDir, "a.txt")), cut);
                assert.isFalse(NodeFS.existsSync(slotDir), cut);
              } else if (
                cut === "after-quarantine-before-marker" ||
                cut === "after-quarantine-marker-publish-fails"
              ) {
                assert.isFalse(NodeFS.existsSync(leafDir), cut);
                assert.isTrue(NodeFS.existsSync(fx.path.join(slotDir, "a.txt")), cut);
                assert.isTrue(NodeFS.existsSync(fx.path.join(slotDir, "b.txt")), cut);
              } else if (cut === "after-publish-before-marker") {
                assert.isTrue(
                  NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8").includes(
                    "Body v2",
                  ),
                  cut,
                );
                assert.isTrue(NodeFS.existsSync(fx.path.join(slotDir, "a.txt")), cut);
              } else if (cut === "mid-discard-partial-quarantine") {
                assert.isTrue(sawMidDiscardWorkerExit, cut);
                assert.isTrue(
                  NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8").includes(
                    "Body v2",
                  ),
                  cut,
                );
                assert.isTrue(NodeFS.existsSync(slotDir), cut);
                assert.isFalse(NodeFS.existsSync(fx.path.join(slotDir, "a.txt")), cut);
              } else {
                // final-commit-rollback-after-discard: new leaf present, quarantine already removed.
                assert.isTrue(
                  NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8").includes(
                    "Body v2",
                  ),
                  cut,
                );
                assert.isFalse(NodeFS.existsSync(slotDir), cut);
              }

              if (
                cut === "after-quarantine-before-marker" ||
                cut === "after-quarantine-marker-publish-fails" ||
                cut === "after-publish-before-marker" ||
                cut === "mid-discard-partial-quarantine" ||
                cut === "final-commit-rollback-after-discard"
              ) {
                // Saved archive in journal remains complete & verifiable for part 3 repair.
                const located = yield* journal.locateUndo(persisted!.opId, "filesystem", "repair");
                assert.isNotNull(located.locators[1], cut);
                const verified = yield* worker.verifyArchive(located.locators[1]!);
                assert.strictEqual(verified.ok, true, cut);
              }
            }).pipe(Effect.provide(fx.buildRuntimeLayer()));
          }
        }),
      ),
  );

  it.live(
    "completes Copy install and update when state directory and checkout reside on distinct devices (cross-volume EXDEV guard)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const undoRootPath = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
          const checkoutDev = NodeFS.lstatSync(fx.repo).dev;
          const virtualUndoDev = BigInt(checkoutDev) + 1000n;
          const realUndoRootDev = BigInt(NodeFS.lstatSync(fx.baseDir).dev);
          const undoRootFds = new Set<number>();

          const crossVolumeNative: typeof openSkillTreeNative = (platform, architecture) => {
            const loaded = openSkillTreeNative(platform, architecture);
            const real = loaded.native;
            return {
              ...loaded,
              native: {
                ...real,
                openRoot: (rootPath) => {
                  const fd = real.openRoot(rootPath);
                  if (rootPath === undoRootPath || rootPath.startsWith(`${undoRootPath}/`)) {
                    undoRootFds.add(fd);
                  }
                  return fd;
                },
                openDirectory: (parentFd, name) => {
                  const fd = real.openDirectory(parentFd, name);
                  if (undoRootFds.has(parentFd)) {
                    undoRootFds.add(fd);
                  }
                  return fd;
                },
                close: (fd) => {
                  undoRootFds.delete(fd);
                  real.close(fd);
                },
                stat: (fd) => {
                  const s = real.stat(fd);
                  return undoRootFds.has(fd) ? { ...s, dev: virtualUndoDev } : s;
                },
                statAt: (dirFd, name) => {
                  const s = real.statAt(dirFd, name);
                  if (s === null) return null;
                  return undoRootFds.has(dirFd) ? { ...s, dev: virtualUndoDev } : s;
                },
                rename: (fromDirFd, fromName, toDirFd, toName, mode) => {
                  if (undoRootFds.has(fromDirFd) !== undoRootFds.has(toDirFd)) {
                    throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
                  }
                  real.rename(fromDirFd, fromName, toDirFd, toName, mode);
                },
              },
            };
          };

          const crossVolumeLayer = fx.buildRuntimeLayer({
            loadNative: crossVolumeNative,
            wrapWorker: (real) => ({
              ...real,
              captureTree: (proof, destination, opts) =>
                real
                  .captureTree(
                    proof,
                    {
                      ...destination,
                      directory: {
                        ...destination.directory,
                        identity: {
                          ...destination.directory.identity,
                          dev: realUndoRootDev,
                        },
                      },
                    },
                    opts,
                  )
                  .pipe(
                    Effect.map((result) =>
                      result.kind === "captured"
                        ? {
                            ...result,
                            archive: {
                              ...result.archive,
                              fileIdentity: {
                                ...result.archive.fileIdentity,
                                dev: virtualUndoDev,
                              },
                            },
                          }
                        : result,
                    ),
                  ),
              verifyArchive: (archive) =>
                real.verifyArchive({
                  ...archive,
                  directory: {
                    ...archive.directory,
                    identity: {
                      ...archive.directory.identity,
                      dev: realUndoRootDev,
                    },
                  },
                }),
              dispatch: (job) =>
                real.dispatch(
                  job.op === "discard" && job.archive !== undefined
                    ? {
                        ...job,
                        archive: {
                          ...job.archive,
                          directory: {
                            ...job.archive.directory,
                            identity: {
                              ...job.archive.directory.identity,
                              dev: realUndoRootDev,
                            },
                          },
                        },
                      }
                    : job,
                ),
            }),
          });

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-xvol",
              componentId: "xvol",
              skillMd: "---\nname: xvol\ndescription: Cross volume v1\n---\nV1\n",
            });
            const refV2 = yield* fx.importPackage(library, {
              packageId: "ws-xvol",
              componentId: "xvol",
              skillMd: "---\nname: xvol\ndescription: Cross volume v2\n---\nV2\n",
            });
            const p1 = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "XVolSkill",
              ref: refV1,
            });
            assert.strictEqual(p1.status, "ready");
            if (p1.status !== "ready") return;
            yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p1.reviewId,
              requestId: SkillOperationRequestId.make("xvol-inst"),
            });
            const placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
              .placementId;

            const p2 = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
            });
            assert.strictEqual(p2.status, "ready");
            if (p2.status !== "ready") return;
            const updRes = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p2.reviewId,
              requestId: SkillOperationRequestId.make("xvol-upd"),
            });
            assert.strictEqual(updRes.operation.status, "applied");
            const located = yield* journal.locateUndo(updRes.operation.opId, "filesystem", "undo");
            assert.strictEqual(located.locators[0]?.directory.identity.dev, virtualUndoDev);
            const verified = yield* worker.verifyArchive(located.locators[0]!);
            assert.strictEqual(verified.ok, true);
          }).pipe(Effect.provide(crossVolumeLayer));
        }),
      ),
  );
});

describe("SkillPlacements (C4 Copy removal)", () => {
  const listUndoRootEntries = (baseDir: string): ReadonlyArray<string> => {
    const undoRoot = `${baseDir}/userdata/library/undo/v1`;
    if (!NodeFS.existsSync(undoRoot)) {
      return [];
    }
    return NodeFS.readdirSync(undoRoot);
  };

  it.live(
    "keeps the published source-bound Remove through last close and drops the private hold at admission exit (R-99j)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let beforeLookup:
            | ((requestId: string) => Effect.Effect<unknown, SqlError.SqlError>)
            | undefined;
          let activeRequest: string | undefined;
          let acceptedOp: SkillOperationId | undefined;
          let reservations = 0;
          let privateBinding: Reviews.SkillInventoryPrivateBinding | undefined;
          let bindingLiveAtStep: boolean | undefined;
          const layer = fx.buildSourceRuntimeLayer((journal) => ({
            ...journal,
            findByRequest: (sessionId, requestId) =>
              Effect.suspend(() =>
                (beforeLookup?.(requestId) ?? Effect.void).pipe(
                  Effect.andThen(journal.findByRequest(sessionId, requestId)),
                ),
              ),
            reserve: (input, admission) =>
              journal.reserve(input, admission).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    if (input.requestId !== activeRequest || result.kind !== "reserved") return;
                    acceptedOp = result.operation.opId;
                    reservations += 1;
                  }),
                ),
              ),
            markStepDone: (...args) =>
              Effect.suspend(() => {
                if (args[0] === acceptedOp) bindingLiveAtStep = privateBinding?.isCurrent();
                return journal.markStepDone(...args);
              }),
          }));

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const inventory = yield* SkillInventory.SkillInventory;
            const reviews = yield* Reviews.SkillOperationReviews;
            yield* executor.classifyOnStart();
            const ref = yield* fx.importPackage(library, {
              packageId: "ws-held-source",
              componentId: "held-source",
              skillMd: "---\nname: held-source\ndescription: Held source\n---\nBody\n",
            });
            const installation = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "HeldSource",
              ref,
            });
            if (installation.status !== "ready") throw new Error("Expected Install review");
            const installed = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: installation.reviewId,
              requestId: SkillOperationRequestId.make("held-source-install"),
            });
            assert.strictEqual(installed.operation.status, "applied");
            const placement = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(installed.operation.opId),
            ).placement;
            const list = { target: { kind: "project", projectId: PROJECT_1 } } as const;
            const snapshot = Effect.fnUntraced(function* () {
              const { snapshotId, rows } = yield* inventory.listInventory(list, SESSION);
              const row = rows.find((row) => row.name === "held-source")!;
              return { snapshotId, copyId: row.copyId, aliasId: row.aliases[0]!.aliasId };
            });
            const lookupFailure = new SqlError.SqlError({
              reason: new SqlError.UnknownError({ cause: new Error("owner lookup unavailable") }),
            });
            const reviewContext = {
              ...SESSION,
              environmentId: ENV_ID,
              operationClass: "filesystem",
            } as const;

            for (const cut of ["lookup-fails", "accepted"] as const) {
              const oldHandle = yield* snapshot();
              const preview = placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: placement.placementId,
                sourceWitness: oldHandle,
              });
              const ready = yield* preview;
              const unused = yield* preview;
              if (ready.status !== "ready" || unused.status !== "ready")
                throw new Error("Expected source-bound reviews");
              const lookupEntered = yield* Deferred.make<void>();
              const resumeLookup = yield* Deferred.make<void>();
              const input = {
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: ready.reviewId,
                requestId: SkillOperationRequestId.make(`held-source-${cut}`),
              };
              activeRequest = input.requestId;
              let reads = 0;
              beforeLookup = (requestId) => {
                if (requestId !== activeRequest || ++reads !== 2) return Effect.void;
                return Deferred.succeed(lookupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeLookup)),
                  Effect.andThen(cut === "lookup-fails" ? Effect.fail(lookupFailure) : Effect.void),
                );
              };
              const waiter = yield* Effect.forkScoped(
                Effect.result(placements.applyCopyRemove(input)),
              );
              yield* Deferred.await(lookupEntered);
              let sockets = 2;
              const close = Effect.gen(function* () {
                if (--sockets === 0) {
                  privateBinding = yield* reviews.release(SESSION.sessionId);
                  yield* inventory.releaseSession(SESSION.sessionId, privateBinding);
                }
              });
              yield* close;
              assert.isNull(
                (yield* reviews.peek(ready.reviewId, reviewContext)).claimedByRequestId,
              );
              const publicBinding = yield* SkillInventory.readSkillMutationBinding(
                SESSION,
                oldHandle,
              );
              yield* close;
              assert.isTrue(privateBinding?.isCurrent());
              assert.isFalse(publicBinding.isCurrent());
              assert.strictEqual(
                (yield* Effect.flip(SkillInventory.readSkillMutationBinding(SESSION, oldHandle)))
                  .reason,
                "snapshot-expired",
              );
              const reconnect = yield* snapshot();
              assert.notEqual(reconnect.snapshotId, oldHandle.snapshotId);
              const newBinding = yield* SkillInventory.readSkillMutationBinding(SESSION, reconnect);
              assert.strictEqual(newBinding.generationId, publicBinding.generationId);
              yield* Deferred.succeed(resumeLookup, undefined);
              const answer = yield* Fiber.join(waiter);
              assert.isFalse(privateBinding?.isCurrent());
              if (cut === "accepted") {
                assert.strictEqual(answer._tag, "Success");
                if (answer._tag === "Success")
                  assert.strictEqual(answer.success.operation.status, "applied");
                assert.strictEqual(reservations, 1);
                assert.isFalse(bindingLiveAtStep);
              } else {
                assert.strictEqual(answer._tag, "Failure");
                if (answer._tag === "Failure")
                  assert.strictEqual(answer.failure.reason, "storage-error");
                assert.strictEqual(reservations, 0);
                assert.isTrue(newBinding.isCurrent());
                for (const reviewId of [ready.reviewId, unused.reviewId]) {
                  const refusal = yield* Effect.flip(
                    placements.applyCopyRemove({
                      ...input,
                      reviewId,
                      requestId: SkillOperationRequestId.make("held-source-reconnect"),
                    }),
                  );
                  assert.strictEqual(refusal.reason, "review-invalid");
                }
              }
            }
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.live(
    "removes owned Copies across environment, registered Git (2-step and 3-step), and T3 worktree, deletes placement rows atomically, and saves verifiable preimage archives",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const wtPath = fx.path.join(fx.root, "wt-remove");
          runGit(fx.repo, "worktree", "add", "-q", "-b", "wt-remove-branch", wtPath);
          const wtGitDir = runGit(wtPath, "rev-parse", "--path-format=absolute", "--git-dir");
          NodeFS.writeFileSync(fx.path.join(wtGitDir, T3_WORKTREE_MARKER), "t3\n");
          yield* fx.fs.makeDirectory(fx.path.join(wtPath, ".agents", "skills"), {
            recursive: true,
          });
          fx.rows.threads.set(THREAD_1, fx.makeThread(wtPath, PROJECT_1));

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-rm-kit",
              componentId: "rm",
              skillMd: "---\nname: rm\ndescription: Remove fixture\n---\nBody\n",
              supportFiles: [
                { path: "bin/run.sh", bytes: "#!/bin/sh\necho hi\n", executable: true },
              ],
            });

            const installOne = Effect.fn(function* (
              destination: Target.SkillMutationDestination,
              leaf: string,
              suffix: string,
            ) {
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination,
                leaf,
                ref,
              });
              assert.strictEqual(p.status, "ready");
              if (p.status !== "ready") throw new Error("install preview failed");
              const res = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`rm-inst-${suffix}`),
              });
              assert.strictEqual(res.operation.status, "applied");
              const found = yield* store.findPlacementByLastOperationId(res.operation.opId);
              assert.isTrue(Option.isSome(found));
              return Option.getOrThrow(found);
            });

            const envRow = yield* installOne({ kind: "environment" }, "RmEnv", "env");
            const regRow1 = yield* installOne(
              { kind: "registered", projectId: PROJECT_1 },
              "RmReg1",
              "reg1",
            );
            const regRow2 = yield* installOne(
              { kind: "registered", projectId: PROJECT_1 },
              "RmReg2",
              "reg2",
            );
            const wtRow = yield* installOne(
              { kind: "checkout", projectId: PROJECT_1, threadId: THREAD_1 },
              "RmWt",
              "wt",
            );

            // 1. Registered Git 2-step removal (exclude already present).
            const regP1 = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: regRow1.placement.placementId,
            });
            assert.strictEqual(regP1.status, "ready");
            if (regP1.status !== "ready") return;
            assert.strictEqual(regP1.classification, "unchanged");
            assert.deepStrictEqual(regP1.steps, ["quarantine-copy", "discard-quarantine"]);
            const removedTarget = regP1.wirePreview.targets[0]!;
            assert.strictEqual(
              removedTarget.path,
              fx.path.join(fx.repo, ".agents", "skills", "RmReg1"),
            );
            assert.strictEqual(removedTarget.gitEffect, "stageable-copy");
            assert.deepStrictEqual(removedTarget.after, {
              entryKind: "absent",
              treeFingerprint: null,
            });
            assert.deepStrictEqual(removedTarget.inverse, { available: true });

            const regRes1 = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: regP1.reviewId,
              requestId: SkillOperationRequestId.make("rm-reg1"),
            });
            assert.strictEqual(regRes1.receipt, "reserved");
            assert.strictEqual(regRes1.operation.kind, "remove-copy");
            assert.strictEqual(regRes1.operation.status, "applied");
            assert.strictEqual(regRes1.operation.preimageRef, regRes1.operation.opId);
            assert.isAbove(regRes1.operation.reservedBytes, 0);
            assert.deepStrictEqual(
              regRes1.operation.steps.map((s) => ({
                state: s.state,
                receiptKind: s.receipt?.kind ?? null,
                hasArchive: s.undo?.format === "tree-archive-v1",
              })),
              [
                { state: "done", receiptKind: "tree", hasArchive: true },
                { state: "done", receiptKind: "absent", hasArchive: false },
              ],
            );
            assert.isFalse(NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "RmReg1")));
            assert.isTrue(
              Option.isNone(yield* store.findPlacementById(regRow1.placement.placementId)),
            );
            const located1 = yield* journal.locateUndo(
              regRes1.operation.opId,
              "filesystem",
              "undo",
            );
            assert.strictEqual(located1.locators.length, 2);
            assert.isNotNull(located1.locators[0]);
            assert.isNull(located1.locators[1]);
            const verified1 = yield* worker.verifyArchive(located1.locators[0]!);
            assert.strictEqual(verified1.ok, true);
            if (verified1.ok) {
              assert.strictEqual(verified1.fileCount, 2);
            }

            // 2. Registered Git 3-step removal after exclude cleared.
            const commonGitDir = runGit(
              fx.repo,
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            );
            NodeFS.writeFileSync(fx.path.join(commonGitDir, "info", "exclude"), "# cleared\n");
            const regP2 = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: regRow2.placement.placementId,
            });
            assert.strictEqual(regP2.status, "ready");
            if (regP2.status !== "ready") return;
            assert.deepStrictEqual(regP2.steps, [
              "ensure-git-exclude",
              "quarantine-copy",
              "discard-quarantine",
            ]);
            const regRes2 = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: regP2.reviewId,
              requestId: SkillOperationRequestId.make("rm-reg2"),
            });
            assert.strictEqual(regRes2.operation.status, "applied");
            assert.isFalse(NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "RmReg2")));
            assert.isTrue(
              Option.isNone(yield* store.findPlacementById(regRow2.placement.placementId)),
            );
            assert.deepStrictEqual(
              NodeFS.readdirSync(fx.repo).filter((name) => name.startsWith(".t3-skill-")),
              [],
            );

            // 3. Environment and T3 worktree removals.
            for (const [label, row, leafDir] of [
              ["env", envRow, fx.path.join(fx.home, ".agents", "skills", "RmEnv")],
              ["wt", wtRow, fx.path.join(wtPath, ".agents", "skills", "RmWt")],
            ] as const) {
              const p = yield* placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: row.placement.placementId,
              });
              assert.strictEqual(p.status, "ready", label);
              if (p.status !== "ready") return;
              const applied = yield* placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`rm-${label}`),
              });
              assert.strictEqual(applied.operation.status, "applied", label);
              assert.isFalse(NodeFS.existsSync(leafDir), label);
              assert.isTrue(
                Option.isNone(yield* store.findPlacementById(row.placement.placementId)),
                label,
              );
            }
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "enforces local-edit exact-preimage review, rejects edit after Preview, preserves identical-provenance replacement, and enforces protected ancestor and pre-reserve capture refusals on Copy removal",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let quotaPlacementId!: SkillPlacementId;

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-rm-guards",
              componentId: "rmg",
              skillMd: "---\nname: rmg\ndescription: Remove guards\n---\nInitial\n",
            });

            const installLeaf = Effect.fn(function* (leaf: string, suffix: string) {
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf,
                ref,
              });
              assert.strictEqual(p.status, "ready");
              if (p.status !== "ready") throw new Error("install preview failed");
              const res = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`rmg-inst-${suffix}`),
              });
              return Option.getOrThrow(
                yield* store.findPlacementByLastOperationId(res.operation.opId),
              ).placement.placementId;
            });

            const editId = yield* installLeaf("RmEdit", "edit");
            const replaceId = yield* installLeaf("RmReplace", "replace");
            const capId = yield* installLeaf("RmCap", "cap");
            quotaPlacementId = capId;

            const editDir = fx.path.join(fx.repo, ".agents", "skills", "RmEdit");
            NodeFS.writeFileSync(fx.path.join(editDir, "note.txt"), "local edit 1\n");

            // Refused by default on local edits.
            const refusedEdit = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: editId,
            });
            assert.strictEqual(refusedEdit.status, "refused");
            if (refusedEdit.status === "refused") {
              assert.strictEqual(refusedEdit.reason, "changed-copy");
              assert.strictEqual(refusedEdit.classification, "edited");
            }

            // Explicit overwriteEdited previews exact edited tree; edit after Preview refuses before reserve.
            const editP1 = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: editId,
              overwriteEdited: true,
            });
            assert.strictEqual(editP1.status, "ready");
            if (editP1.status !== "ready") return;
            NodeFS.writeFileSync(fx.path.join(editDir, "note.txt"), "local edit 2\n");
            const editAfterReq = SkillOperationRequestId.make("rm-edit-after-preview");
            const editErr = yield* Effect.flip(
              placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: editP1.reviewId,
                requestId: editAfterReq,
              }),
            );
            assert.strictEqual(editErr.reason, "changed");
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, editAfterReq));

            // Fresh review succeeds and archives edited bytes.
            const editP2 = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: editId,
              overwriteEdited: true,
            });
            assert.strictEqual(editP2.status, "ready");
            if (editP2.status !== "ready") return;
            const editRes = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: editP2.reviewId,
              requestId: SkillOperationRequestId.make("rm-edit-ok"),
            });
            assert.strictEqual(editRes.operation.status, "applied");
            const locatedEdit = yield* journal.locateUndo(
              editRes.operation.opId,
              "filesystem",
              "undo",
            );
            const verifiedEdit = yield* worker.verifyArchive(locatedEdit.locators[0]!);
            assert.strictEqual(verifiedEdit.ok, true);
            if (verifiedEdit.ok) {
              assert.strictEqual(verifiedEdit.fileCount, 2);
            }

            // Replacement with identical provenance is refused & preserved even with overwriteEdited: true!
            const replaceDir = fx.path.join(fx.repo, ".agents", "skills", "RmReplace");
            const cloneDir = fx.path.join(fx.root, "rm-identical-clone");
            NodeFS.cpSync(replaceDir, cloneDir, { recursive: true });
            const repIno = NodeFS.lstatSync(cloneDir).ino;
            NodeFS.rmSync(replaceDir, { recursive: true, force: true });
            NodeFS.renameSync(cloneDir, replaceDir);
            assert.strictEqual(
              verifyCopyProvenance(readTreeFilesForProvenance(replaceDir)).kind,
              "verified",
            );
            const repPreview = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: replaceId,
              overwriteEdited: true,
            });
            assert.strictEqual(repPreview.status, "refused");
            if (repPreview.status === "refused") {
              assert.strictEqual(repPreview.reason, "target-conflict");
              assert.strictEqual(repPreview.classification, "replaced");
            }
            assert.strictEqual(NodeFS.lstatSync(replaceDir).ino, repIno);

            // Over-cap at Preview (>16 MiB) and folded sibling collision (not-reproducible) before reserve.
            const capDir = fx.path.join(fx.repo, ".agents", "skills", "RmCap");
            const sixMib = Buffer.alloc(6 * 1024 * 1024, 0x51);
            NodeFS.writeFileSync(fx.path.join(capDir, "a.bin"), sixMib);
            NodeFS.writeFileSync(fx.path.join(capDir, "b.bin"), sixMib);
            NodeFS.writeFileSync(fx.path.join(capDir, "c.bin"), sixMib);
            const overCapP = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: capId,
              overwriteEdited: true,
            });
            assert.strictEqual(overCapP.status, "refused");
            if (overCapP.status === "refused") {
              assert.strictEqual(overCapP.reason, "preimage-too-large");
            }
            NodeFS.rmSync(fx.path.join(capDir, "a.bin"));
            NodeFS.rmSync(fx.path.join(capDir, "b.bin"));
            NodeFS.rmSync(fx.path.join(capDir, "c.bin"));

            NodeFS.writeFileSync(fx.path.join(capDir, "1.txt"), "one\n");
            NodeFS.writeFileSync(fx.path.join(capDir, "\u2460.txt"), "circled one\n");
            const collideP = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: capId,
              overwriteEdited: true,
            });
            assert.strictEqual(collideP.status, "ready");
            if (collideP.status === "ready") {
              const req = SkillOperationRequestId.make("rm-not-reproducible");
              const err = yield* Effect.flip(
                placements.applyCopyRemove({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: collideP.reviewId,
                  requestId: req,
                }),
              );
              assert.strictEqual(err.reason, "not-reproducible");
              assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
              assert.deepStrictEqual(
                listUndoRootEntries(fx.baseDir).filter((name) => name.startsWith(".staging-")),
                [],
              );
            }
            NodeFS.rmSync(fx.path.join(capDir, "1.txt"));
            NodeFS.rmSync(fx.path.join(capDir, "\u2460.txt"));
          }).pipe(Effect.provide(fx.defaultLayer));

          // Quota exhausted refuses before reserve.
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const now = yield* Clock.currentTimeMillis;
            for (let index = 0; index < 16; index += 1) {
              const opId = `${index.toString(16).padStart(2, "0")}${"c".repeat(30)}`;
              const reservedBytes = index < 15 ? 16 * 1024 * 1024 : 8 * 1024 * 1024;
              yield* sql`
                INSERT INTO skill_operations (
                  op_id, issuer_session_id, request_id, target_identity, operation_kind,
                  schema_version, status, precondition_digest, plan_json, preimage_ref,
                  reserved_bytes, created_at, finished_at, project_id
                ) VALUES (
                  ${opId}, ${SESSION.sessionId}, ${`rm-quota-seed-${index}`},
                  ${`skill:v1:rm-quota-seed-${index}`}, 'remove-copy', 1, 'repair-required',
                  ${"d".repeat(64)}, '{}', ${opId}, ${reservedBytes}, ${now}, ${now}, ${null}
                )
              `;
            }

            const p = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId: quotaPlacementId,
            });
            assert.strictEqual(p.status, "ready");
            if (p.status !== "ready") return;
            const req = SkillOperationRequestId.make("rm-quota-exhausted");
            const err = yield* Effect.flip(
              placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: req,
              }),
            );
            assert.strictEqual(err.reason, "undo-capacity");
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }),
      ),
  );

  it.live(
    "settles Copy removal crash cuts across exclude, quarantine, mid-discard and final commit across fresh restarts without calling restore (R-79)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const cuts = [
            "after-exclude-marker-healthy",
            "after-exclude-marker-corrupt-archive",
            "after-quarantine-before-marker",
            "mid-discard-partial-quarantine",
            "final-commit-rollback-after-discard",
          ] as const;

          for (const cut of cuts) {
            const fx = yield* createFixture();
            let placementId!: SkillPlacementId;

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const ref = yield* fx.importPackage(library, {
                packageId: `ws-rm-cut-${cut}`,
                componentId: "rmcut",
                skillMd: "---\nname: rmcut\ndescription: Remove cut\n---\nBody\n",
                supportFiles: [
                  { path: "a.txt", bytes: "alpha\n" },
                  { path: "b.txt", bytes: "beta\n" },
                ],
              });
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "RmCutSkill",
                ref,
              });
              assert.strictEqual(p.status, "ready", cut);
              if (p.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make(`rmcut-inst-${cut}`),
              });
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
              const commonGitDir = runGit(
                fx.repo,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
              );
              NodeFS.writeFileSync(fx.path.join(commonGitDir, "info", "exclude"), "# cleared\n");
            }).pipe(Effect.provide(fx.defaultLayer));

            let restoreCalls = 0;
            let removeOpId: string | null = null;
            const cutReqId = SkillOperationRequestId.make(`rmcut-op-${cut}`);
            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: new Error(`injected-${cut}`),
                message: `injected-${cut}`,
              }),
            });

            let sawMidDiscardWorkerExit = false;
            const workerEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillMutationWorkerMain.ts"),
            ).href;
            const nativeEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillTreeNative.ts"),
            ).href;
            const faultLayer = fx.buildRuntimeLayer({
              ...(cut === "mid-discard-partial-quarantine"
                ? {
                    workerConfig: {
                      launch: () => ({
                        command: process.execPath,
                        args: [
                          "--input-type=module",
                          "-e",
                          `import { runSkillMutationWorker } from ${JSON.stringify(workerEntry)};
import { openSkillTreeNative } from ${JSON.stringify(nativeEntry)};
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    return {
      ...library,
      native: {
        ...library.native,
        unlink: (dirFd, name, kind) => {
          library.native.unlink(dirFd, name, kind);
          if (name === "a.txt") {
            process.exit(1);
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
                      onEvent: (event) => {
                        if (event.type === "exit") {
                          sawMidDiscardWorkerExit = true;
                        }
                      },
                    },
                  }
                : {}),
              wrapWorker: (real) => ({
                ...real,
                restore: (...args) => {
                  restoreCalls += 1;
                  return real.restore(...args);
                },
                quarantine: (...args) => {
                  if (
                    cut === "after-exclude-marker-healthy" ||
                    cut === "after-exclude-marker-corrupt-archive"
                  ) {
                    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                  }
                  return real.quarantine(...args);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      removeOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) => {
                  if (cut === "after-quarantine-before-marker" && ordinal === 1) {
                    return Effect.fail(sqlErr);
                  }
                  return real.markStepDone(opId, ordinal, receipt);
                },
                finish: (opId, status, details) => {
                  if (opId === removeOpId && status !== "applied") {
                    return Effect.fail(sqlErr);
                  }
                  return real.finish(opId, status, details);
                },
              }),
              wrapStore: (real) => ({
                ...real,
                deleteCopyPlacementCas: (...args) => {
                  if (cut === "final-commit-rollback-after-discard") {
                    return Effect.fail(sqlErr);
                  }
                  return real.deleteCopyPlacementCas(...args);
                },
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const preview = yield* placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId,
              });
              assert.strictEqual(preview.status, "ready", cut);
              if (preview.status !== "ready") return;
              yield* Effect.result(
                placements.applyCopyRemove({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: cutReqId,
                }),
              );
            }).pipe(Effect.provide(faultLayer));

            assert.strictEqual(restoreCalls, 0, cut);
            assert.isNotNull(removeOpId, cut);

            if (cut === "after-exclude-marker-corrupt-archive") {
              const archivePath = fx.path.join(
                fx.baseDir,
                "userdata",
                "library",
                "undo",
                "v1",
                removeOpId!,
                "1.bin",
              );
              const bytes = NodeFS.readFileSync(archivePath);
              bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
              NodeFS.writeFileSync(archivePath, bytes);
            }

            yield* Effect.gen(function* () {
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              const store = yield* SkillPlacementStore;
              const worker = yield* Worker.SkillMutationWorker;
              const sql = yield* SqlClient.SqlClient;
              yield* executor.classifyOnStart();

              const persisted = yield* journal.findByRequest(SESSION.sessionId, cutReqId);
              assert.isNotNull(persisted, cut);
              const expectedStatus =
                cut === "after-exclude-marker-healthy" ? "partial" : "repair-required";
              assert.strictEqual(persisted!.status, expectedStatus, cut);

              const expectedStepStates =
                cut === "after-exclude-marker-healthy" ||
                cut === "after-exclude-marker-corrupt-archive" ||
                cut === "after-quarantine-before-marker"
                  ? ["done", "pending", "pending"]
                  : ["done", "done", "pending"];
              assert.deepStrictEqual(
                persisted!.steps.map((step) => step.state),
                expectedStepStates,
                cut,
              );

              const [claimRow] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${persisted!.opId}
              `;
              if (expectedStatus === "partial") {
                assert.strictEqual(claimRow?.count ?? 0, 0, cut);
              } else {
                assert.isAbove(claimRow?.count ?? 0, 0, cut);
              }

              // Placement row must STILL exist on every non-applied cut!
              assert.isTrue(Option.isSome(yield* store.findPlacementById(placementId)), cut);

              const leafDir = fx.path.join(fx.repo, ".agents", "skills", "RmCutSkill");
              const slotDir = fx.path.join(fx.repo, `.t3-skill-quarantine-${removeOpId}`);
              if (
                cut === "after-exclude-marker-healthy" ||
                cut === "after-exclude-marker-corrupt-archive"
              ) {
                assert.isTrue(NodeFS.existsSync(fx.path.join(leafDir, "a.txt")), cut);
                assert.isFalse(NodeFS.existsSync(slotDir), cut);
              } else if (cut === "after-quarantine-before-marker") {
                assert.isFalse(NodeFS.existsSync(leafDir), cut);
                assert.isTrue(NodeFS.existsSync(fx.path.join(slotDir, "a.txt")), cut);
                assert.isTrue(NodeFS.existsSync(fx.path.join(slotDir, "b.txt")), cut);
              } else if (cut === "mid-discard-partial-quarantine") {
                assert.isTrue(sawMidDiscardWorkerExit, cut);
                assert.isFalse(NodeFS.existsSync(leafDir), cut);
                assert.isTrue(NodeFS.existsSync(slotDir), cut);
                assert.isFalse(NodeFS.existsSync(fx.path.join(slotDir, "a.txt")), cut);
              } else {
                // final-commit-rollback-after-discard: both leaf and quarantine are absent.
                assert.isFalse(NodeFS.existsSync(leafDir), cut);
                assert.isFalse(NodeFS.existsSync(slotDir), cut);
              }

              if (
                cut === "after-quarantine-before-marker" ||
                cut === "mid-discard-partial-quarantine" ||
                cut === "final-commit-rollback-after-discard"
              ) {
                const located = yield* journal.locateUndo(persisted!.opId, "filesystem", "repair");
                assert.isNotNull(located.locators[1], cut);
                const verified = yield* worker.verifyArchive(located.locators[1]!);
                assert.strictEqual(verified.ok, true, cut);
              }
            }).pipe(Effect.provide(fx.buildRuntimeLayer()));
          }
        }),
      ),
  );
});

describe("SkillPlacements (C4 Copy Undo)", () => {
  it.live(
    "undoes Copy install by capturing its own preimage, removing the tree and placement, recording undoneByOpId, and refusing repeat Undo, post-install edits, and >16 MiB installs",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-undo-inst",
              componentId: "uinst",
              skillMd: "---\nname: uinst\ndescription: Undo install\n---\nBody\n",
              supportFiles: [
                { path: "bin/tool.sh", bytes: "#!/bin/sh\necho ok\n", executable: true },
              ],
            });

            // 1. Clean Undo of Install in registered Git.
            const p1 = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoInstClean",
              ref,
            });
            assert.strictEqual(p1.status, "ready");
            if (p1.status !== "ready") return;
            const instRes = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p1.reviewId,
              requestId: SkillOperationRequestId.make("uinst-apply-1"),
            });
            assert.strictEqual(instRes.operation.status, "applied");
            const installedPlacement = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(instRes.operation.opId),
            );

            const undoPreview = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: instRes.operation.opId,
            });
            assert.strictEqual(undoPreview.status, "ready");
            if (undoPreview.status !== "ready") return;
            assert.strictEqual(undoPreview.undoMode, "undo-install-copy");
            assert.strictEqual(undoPreview.wirePreview.direction, "undo");
            assert.deepStrictEqual(undoPreview.wirePreview.action, { kind: "remove-copy" });
            assert.strictEqual(undoPreview.wirePreview.targets[0]!.after.entryKind, "absent");
            assert.strictEqual(undoPreview.capturesOwnPreimage, true);
            assert.deepStrictEqual(undoPreview.steps, ["quarantine-copy", "discard-quarantine"]);

            const undoRes = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: undoPreview.reviewId,
              requestId: SkillOperationRequestId.make("uinst-undo-1"),
            });
            assert.strictEqual(undoRes.receipt, "reserved");
            assert.strictEqual(undoRes.operation.kind, "remove-copy");
            assert.strictEqual(undoRes.operation.undoOfOpId, instRes.operation.opId);
            assert.strictEqual(undoRes.operation.status, "applied");
            // Undo of Install captures its own preimage!
            assert.strictEqual(undoRes.operation.preimageRef, undoRes.operation.opId);
            assert.isAbove(undoRes.operation.reservedBytes, 0);
            const ownLocated = yield* journal.locateUndo(
              undoRes.operation.opId,
              "filesystem",
              "undo",
            );
            assert.isNotNull(ownLocated.locators[0]);
            const ownVerified = yield* worker.verifyArchive(ownLocated.locators[0]!);
            assert.strictEqual(ownVerified.ok, true);

            assert.isFalse(
              NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "UndoInstClean")),
            );
            assert.isTrue(
              Option.isNone(
                yield* store.findPlacementById(installedPlacement.placement.placementId),
              ),
            );
            const sourceAfterUndo = yield* journal.findById(instRes.operation.opId, {
              includePaths: true,
            });
            assert.strictEqual(sourceAfterUndo?.undoneByOpId, undoRes.operation.opId);

            // Second Undo of same op refused already-undone.
            const repeatUndo = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: instRes.operation.opId,
            });
            assert.strictEqual(repeatUndo.status, "refused");
            if (repeatUndo.status === "refused") {
              assert.strictEqual(repeatUndo.reason, "already-undone");
            }

            // 2. Post-install local edit refuses Undo as changed (preserves user edit).
            const p2 = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoInstEdited",
              ref,
            });
            assert.strictEqual(p2.status, "ready");
            if (p2.status !== "ready") return;
            const inst2 = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p2.reviewId,
              requestId: SkillOperationRequestId.make("uinst-apply-2"),
            });
            const editedLeaf = fx.path.join(fx.repo, ".agents", "skills", "UndoInstEdited");
            NodeFS.writeFileSync(fx.path.join(editedLeaf, "extra.txt"), "user work\n");
            const editedUndoPreview = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: inst2.operation.opId,
            });
            assert.strictEqual(editedUndoPreview.status, "refused");
            if (editedUndoPreview.status === "refused") {
              assert.strictEqual(editedUndoPreview.reason, "changed");
            }
            assert.isTrue(NodeFS.existsSync(fx.path.join(editedLeaf, "extra.txt")));

            // 3. Over-16 MiB installed Copy (18 MiB across three 6 MiB files) refuses Undo preview as undo-unavailable.
            const sixMib = Buffer.alloc(6 * 1024 * 1024, 0x61);
            const bigRef = yield* fx.importPackage(library, {
              packageId: "ws-undo-big",
              componentId: "ubig",
              skillMd: "---\nname: ubig\ndescription: Large install\n---\nBig\n",
              supportFiles: [
                { path: "a.bin", bytes: sixMib },
                { path: "b.bin", bytes: sixMib },
                { path: "c.bin", bytes: sixMib },
              ],
            });
            const p3 = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoInstBig",
              ref: bigRef,
            });
            assert.strictEqual(p3.status, "ready");
            if (p3.status !== "ready") return;
            assert.deepStrictEqual(p3.wirePreview.undo, {
              available: false,
              reason: "preimage-too-large",
            });
            assert.deepStrictEqual(p3.wirePreview.targets[0]!.inverse, p3.wirePreview.undo);
            const instBig = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: p3.reviewId,
              requestId: SkillOperationRequestId.make("uinst-apply-big"),
            });
            assert.strictEqual(instBig.operation.status, "applied");
            const bigUndoPreview = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: instBig.operation.opId,
            });
            assert.strictEqual(bigUndoPreview.status, "refused");
            if (bigUndoPreview.status === "refused") {
              assert.strictEqual(bigUndoPreview.reason, "undo-unavailable");
            }

            const cap = 16 * 1024 * 1024;
            const skillMd =
              "---\nname: undo-limit\ndescription: Undo limit\nmetadata:\n  value: 7\n---\n";
            const directories = ["support", "support/shared"];
            const files = ["a", "b"].map((char) => `support/shared/${char.repeat(80)}.bin`);
            // Header followed by one record for each path, including the root.
            const archivePaths = ["", ...directories, "SKILL.md", ...files];
            const overhead =
              20 + archivePaths.reduce((sum, path) => sum + 10 + Buffer.byteLength(path), 0);
            for (const extra of [0, 1]) {
              const half = 8 * 1024 * 1024;
              const leaf = `UndoLimit-${extra}`;
              const ref = yield* fx.importPackage(library, {
                packageId: `ws-undo-limit-${extra}`,
                componentId: "undo-limit",
                skillMd,
                supportFiles: [
                  { path: files[0]!, bytes: Buffer.alloc(half, 0x61) },
                  {
                    path: files[1]!,
                    bytes: Buffer.alloc(
                      cap - overhead - Buffer.byteLength(skillMd) - half + extra,
                      0x62,
                    ),
                  },
                ],
              });
              const preview = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf,
                ref,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") throw new Error("Expected Install review");
              assert.strictEqual(preview.provenance.kind, "db-only");
              assert.strictEqual(preview.files.totalBytes + overhead, cap + extra);
              assert.deepStrictEqual(
                preview.wirePreview.undo,
                extra === 0
                  ? { available: true }
                  : { available: false, reason: "preimage-too-large" },
              );
              assert.deepStrictEqual(
                preview.wirePreview.targets[0]!.inverse,
                preview.wirePreview.undo,
              );
              if (extra !== 0) continue;

              const installed = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: SkillOperationRequestId.make("uinst-apply-limit"),
              });
              assert.strictEqual(installed.operation.status, "applied");
              const undo = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: installed.operation.opId,
              });
              assert.strictEqual(undo.status, "ready");
              if (undo.status !== "ready") throw new Error("Expected Undo review");
              const undone = yield* placements.applyCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: undo.reviewId,
                requestId: SkillOperationRequestId.make("uinst-undo-limit"),
              });
              assert.strictEqual(undone.operation.status, "applied");
              const archive = yield* journal.locateUndo(
                undone.operation.opId,
                "filesystem",
                "undo",
              );
              assert.strictEqual(
                archive.locators.find((item) => item?.byteLength)?.byteLength,
                cap,
              );
            }
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "undoes Copy update by capturing its own preimage, restoring edited preimage with mode masking (& 0o777), preserving installedFingerprint edit detection, and refusing missing/corrupted archive",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const platform = yield* HostProcess.Platform;

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-undo-upd",
              componentId: "uupd",
              skillMd: "---\nname: uupd\ndescription: Undo update v1\n---\nV1 body\n",
              supportFiles: [
                { path: "bin/run.sh", bytes: "#!/bin/sh\necho v1\n", executable: true },
                { path: "sub/data.txt", bytes: "sub v1\n" },
              ],
            });
            const refV2 = yield* fx.importPackage(library, {
              packageId: "ws-undo-upd",
              componentId: "uupd",
              skillMd: "---\nname: uupd\ndescription: Undo update v2\n---\nV2 body\n",
            });

            // Install v1, add a local edit + special mode bits (setuid/sticky), then overwrite-update to v2.
            const instP = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoUpdLeaf",
              ref: refV1,
            });
            assert.strictEqual(instP.status, "ready");
            if (instP.status !== "ready") return;
            const instRes = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: instP.reviewId,
              requestId: SkillOperationRequestId.make("uupd-inst"),
            });
            const placementBefore = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(instRes.operation.opId),
            );
            const placementId = placementBefore.placement.placementId;
            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "UndoUpdLeaf");
            const runSh = fx.path.join(leafDir, "bin", "run.sh");
            const subDir = fx.path.join(leafDir, "sub");
            NodeFS.writeFileSync(fx.path.join(leafDir, "user-edit.txt"), "keep my local edit\n");
            NodeFS.chmodSync(runSh, 0o4755);
            NodeFS.chmodSync(subDir, 0o1755);

            const updP = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(updP.status, "ready");
            if (updP.status !== "ready") return;
            const updRes = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: updP.reviewId,
              requestId: SkillOperationRequestId.make("uupd-apply"),
            });
            assert.strictEqual(updRes.operation.status, "applied");

            // Undo Update -> restores v1 + user-edit.txt with special mode bits stripped!
            const undoP = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: updRes.operation.opId,
            });
            assert.strictEqual(undoP.status, "ready");
            if (undoP.status !== "ready") return;
            assert.strictEqual(undoP.undoMode, "undo-update-copy");
            assert.deepStrictEqual(undoP.wirePreview.action, { kind: "update", mode: "copy" });
            assert.strictEqual(
              undoP.wirePreview.targets[0]!.after.treeFingerprint,
              updP.beforeTree.descriptorDigest,
            );
            assert.strictEqual(undoP.capturesOwnPreimage, true);
            assert.deepStrictEqual(undoP.steps, [
              "quarantine-copy",
              "publish-archive",
              "discard-quarantine",
            ]);

            const undoRes = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: undoP.reviewId,
              requestId: SkillOperationRequestId.make("uupd-undo"),
            });
            assert.strictEqual(undoRes.operation.kind, "update");
            assert.strictEqual(undoRes.operation.undoOfOpId, updRes.operation.opId);
            assert.strictEqual(undoRes.operation.status, "applied");
            // Undo of Update captures its own preimage of v2!
            assert.strictEqual(undoRes.operation.preimageRef, undoRes.operation.opId);
            assert.isAbove(undoRes.operation.reservedBytes, 0);
            const ownLocated = yield* journal.locateUndo(
              undoRes.operation.opId,
              "filesystem",
              "undo",
            );
            assert.isTrue((yield* worker.verifyArchive(ownLocated.locators[0]!)).ok);

            // Verify restored contents & mode masking (& 0o777 strips setuid/sticky on files and dirs).
            assert.strictEqual(
              NodeFS.readFileSync(fx.path.join(leafDir, "user-edit.txt"), "utf8"),
              "keep my local edit\n",
            );
            assert.strictEqual(NodeFS.lstatSync(runSh).mode & 0o7777, 0o755);
            if (platform === "linux") {
              assert.strictEqual(NodeFS.lstatSync(subDir).mode & 0o5777, 0o755);
            } else {
              assert.strictEqual(NodeFS.lstatSync(subDir).mode & 0o7777, 0o755);
            }

            // Placement row restored to v1 with original installedFingerprint -> restored local edits stay classified as edited!
            const restoredRow = Option.getOrThrow(yield* store.findPlacementById(placementId));
            assert.strictEqual(restoredRow.placement.rowVersion, 3);
            assert.strictEqual(restoredRow.placement.revisionId, refV1.revisionId);
            assert.strictEqual(
              restoredRow.placement.installedFingerprint,
              placementBefore.placement.installedFingerprint,
            );
            const silentOverwrite = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
            });
            assert.strictEqual(silentOverwrite.status, "refused");
            if (silentOverwrite.status === "refused") {
              assert.strictEqual(silentOverwrite.reason, "changed-copy");
              assert.strictEqual(silentOverwrite.classification, "edited");
            }

            // Source row records undoneByOpId; second Undo refused already-undone.
            const sourceAfter = yield* journal.findById(updRes.operation.opId, {
              includePaths: true,
            });
            assert.strictEqual(sourceAfter?.undoneByOpId, undoRes.operation.opId);
            const repeat = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: updRes.operation.opId,
            });
            assert.strictEqual(repeat.status, "refused");
            if (repeat.status === "refused") {
              assert.strictEqual(repeat.reason, "already-undone");
            }

            // Missing / corrupted saved archive refuses Undo preview as undo-unavailable.
            const updP2 = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(updP2.status, "ready");
            if (updP2.status !== "ready") return;
            const updRes2 = yield* placements.applyCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: updP2.reviewId,
              requestId: SkillOperationRequestId.make("uupd-apply-2"),
            });
            const archivePath = fx.path.join(
              fx.baseDir,
              "userdata",
              "library",
              "undo",
              "v1",
              updRes2.operation.opId,
              "0.bin",
            );
            NodeFS.rmSync(archivePath);
            const missingArchiveUndo = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: updRes2.operation.opId,
            });
            assert.strictEqual(missingArchiveUndo.status, "refused");
            if (missingArchiveUndo.status === "refused") {
              assert.strictEqual(missingArchiveUndo.reason, "undo-unavailable");
            }
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "undoes Copy removal without capturing a new preimage, re-inserts placement with monotonic rowVersion, strips special mode bits, refuses occupied leaf and missing archive",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          const platform = yield* HostProcess.Platform;

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            const journal = yield* Journal.SkillOperationJournal;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-undo-rm",
              componentId: "urm",
              skillMd: "---\nname: urm\ndescription: Undo remove\n---\nRestored body\n",
              supportFiles: [
                { path: "bin/script.sh", bytes: "#!/bin/sh\necho restored\n", executable: true },
                { path: "dir/file.txt", bytes: "payload\n" },
              ],
            });

            const instP = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoRmLeaf",
              ref,
            });
            assert.strictEqual(instP.status, "ready");
            if (instP.status !== "ready") return;
            const instRes = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: instP.reviewId,
              requestId: SkillOperationRequestId.make("urm-inst"),
            });
            const beforeRow = Option.getOrThrow(
              yield* store.findPlacementByLastOperationId(instRes.operation.opId),
            );
            const placementId = beforeRow.placement.placementId;
            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "UndoRmLeaf");
            const scriptPath = fx.path.join(leafDir, "bin", "script.sh");
            const dirPath = fx.path.join(leafDir, "dir");
            NodeFS.chmodSync(scriptPath, 0o2755);
            NodeFS.chmodSync(dirPath, 0o1755);

            const rmP = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              overwriteEdited: true,
            });
            assert.strictEqual(rmP.status, "ready");
            if (rmP.status !== "ready") return;
            const rmRes = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: rmP.reviewId,
              requestId: SkillOperationRequestId.make("urm-rm"),
            });
            assert.strictEqual(rmRes.operation.status, "applied");
            assert.isFalse(NodeFS.existsSync(leafDir));

            // Occupied leaf refuses Undo Remove and preserves the foreign occupant!
            NodeFS.mkdirSync(leafDir, { recursive: true });
            NodeFS.writeFileSync(fx.path.join(leafDir, "foreign.txt"), "keep me\n");
            const occupiedPreview = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: rmRes.operation.opId,
            });
            assert.strictEqual(occupiedPreview.status, "refused");
            if (occupiedPreview.status === "refused") {
              assert.strictEqual(occupiedPreview.reason, "target-occupied");
            }
            assert.strictEqual(
              NodeFS.readFileSync(fx.path.join(leafDir, "foreign.txt"), "utf8"),
              "keep me\n",
            );
            NodeFS.rmSync(leafDir, { recursive: true, force: true });

            // Clean Undo Remove restores tree with NO own capture (preimageRef: null, reservedBytes: 0).
            const undoP = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: rmRes.operation.opId,
            });
            assert.strictEqual(undoP.status, "ready");
            if (undoP.status !== "ready") return;
            assert.strictEqual(undoP.undoMode, "undo-remove-copy");
            assert.deepStrictEqual(undoP.wirePreview.action, { kind: "install-copy" });
            assert.strictEqual(undoP.wirePreview.targets[0]!.before.entryKind, "absent");
            assert.strictEqual(undoP.capturesOwnPreimage, false);
            assert.deepStrictEqual(undoP.steps, ["publish-archive"]);

            const undoRes = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: undoP.reviewId,
              requestId: SkillOperationRequestId.make("urm-undo"),
            });
            assert.strictEqual(undoRes.operation.kind, "install-copy");
            assert.strictEqual(undoRes.operation.undoOfOpId, rmRes.operation.opId);
            assert.strictEqual(undoRes.operation.status, "applied");
            assert.isNull(undoRes.operation.preimageRef);
            assert.strictEqual(undoRes.operation.reservedBytes, 0);

            // Verify restored files, stripped modes, monotonic rowVersion, and undoneByOpId.
            assert.strictEqual(
              NodeFS.readFileSync(fx.path.join(leafDir, "dir", "file.txt"), "utf8"),
              "payload\n",
            );
            assert.strictEqual(NodeFS.lstatSync(scriptPath).mode & 0o7777, 0o755);
            if (platform === "linux") {
              assert.strictEqual(NodeFS.lstatSync(dirPath).mode & 0o5777, 0o755);
            } else {
              assert.strictEqual(NodeFS.lstatSync(dirPath).mode & 0o7777, 0o755);
            }
            const reinserted = Option.getOrThrow(yield* store.findPlacementById(placementId));
            assert.strictEqual(reinserted.placement.rowVersion, beforeRow.placement.rowVersion + 1);
            assert.strictEqual(reinserted.placement.lastOperationId, undoRes.operation.opId);
            const sourceAfter = yield* journal.findById(rmRes.operation.opId, {
              includePaths: true,
            });
            assert.strictEqual(sourceAfter?.undoneByOpId, undoRes.operation.opId);

            // Corrupted saved archive on a second removal refuses Undo preview as undo-unavailable.
            const rmP2 = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              overwriteEdited: true,
            });
            assert.strictEqual(rmP2.status, "ready");
            if (rmP2.status !== "ready") return;
            const rmRes2 = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: rmP2.reviewId,
              requestId: SkillOperationRequestId.make("urm-rm-2"),
            });
            const archivePath2 = fx.path.join(
              fx.baseDir,
              "userdata",
              "library",
              "undo",
              "v1",
              rmRes2.operation.opId,
              "0.bin",
            );
            const bytes = NodeFS.readFileSync(archivePath2);
            bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
            NodeFS.writeFileSync(archivePath2, bytes);
            const corruptUndo = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: rmRes2.operation.opId,
            });
            assert.strictEqual(corruptUndo.status, "refused");
            if (corruptUndo.status === "refused") {
              assert.strictEqual(corruptUndo.reason, "undo-unavailable");
            }
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );

  it.live(
    "refuses exclude-only partial Undo (proved prefix only), settles Undo crash cuts across quarantine/publish-archive/mid-discard/final-commit without calling restore (R-79), and completes cross-volume Undo Update",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;

          // Part 1: Exclude-only partial Copy operation refuses Undo (proved prefix has no Copy change).
          {
            const fx = yield* createFixture();
            let partialInstallOpId: string | null = null;
            const partialLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishCopy: () =>
                  Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      partialInstallOpId = res.operation.opId;
                    }),
                  ),
              }),
            });
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const ref = yield* fx.importPackage(library, {
                packageId: "ws-partial-prefix",
                componentId: "pp",
                skillMd: "---\nname: pp\ndescription: Partial prefix\n---\nBody\n",
              });
              const p = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "PartialOnly",
                ref,
              });
              assert.strictEqual(p.status, "ready");
              if (p.status !== "ready") return;
              const res = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p.reviewId,
                requestId: SkillOperationRequestId.make("partial-prefix-inst"),
              });
              assert.strictEqual(res.operation.status, "partial");

              const undoPartial = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: res.operation.opId,
              });
              assert.strictEqual(undoPartial.status, "refused");
              if (undoPartial.status === "refused") {
                assert.strictEqual(undoPartial.reason, "undo-unavailable");
              }
            }).pipe(Effect.provide(partialLayer));
            assert.isNotNull(partialInstallOpId);
          }

          // Part 2: Undo Update crash cuts (publishArchive fail after quarantine, mid-discard, final commit rollback) + R-79.
          const undoUpdateCuts = [
            "publish-archive-fails-after-quarantine",
            "mid-discard-partial-quarantine",
            "final-commit-rollback-after-discard",
          ] as const;
          for (const cut of undoUpdateCuts) {
            const fx = yield* createFixture();
            let updateOpId!: SkillOperationId;
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: `ws-ucut-${cut}`,
                componentId: "ucut",
                skillMd: "---\nname: ucut\ndescription: V1\n---\nV1\n",
                supportFiles: [{ path: "x.txt", bytes: "v1\n" }],
              });
              const refV2 = yield* fx.importPackage(library, {
                packageId: `ws-ucut-${cut}`,
                componentId: "ucut",
                skillMd: "---\nname: ucut\ndescription: V2\n---\nV2\n",
                supportFiles: [
                  { path: "a.txt", bytes: "a\n" },
                  { path: "b.txt", bytes: "b\n" },
                ],
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "UCutLeaf",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready", cut);
              if (p1.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make(`ucut-inst-${cut}`),
              });
              const pid = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
              const p2 = yield* placements.previewCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: pid,
                ref: refV2,
              });
              assert.strictEqual(p2.status, "ready", cut);
              if (p2.status !== "ready") return;
              const upd = yield* placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p2.reviewId,
                requestId: SkillOperationRequestId.make(`ucut-upd-${cut}`),
              });
              assert.strictEqual(upd.operation.status, "applied", cut);
              updateOpId = upd.operation.opId;
            }).pipe(Effect.provide(fx.defaultLayer));

            let restoreCalls = 0;
            let undoOpId: string | null = null;
            const undoReq = SkillOperationRequestId.make(`ucut-undo-${cut}`);
            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: new Error(`injected-undo-${cut}`),
                message: `injected-undo-${cut}`,
              }),
            });

            const faultLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                restore: (...args) => {
                  restoreCalls += 1;
                  return real.restore(...args);
                },
                publishArchive: (...args) => {
                  if (cut === "publish-archive-fails-after-quarantine") {
                    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                  }
                  return real.publishArchive(...args);
                },
                dispatch: (job) => {
                  if (cut === "mid-discard-partial-quarantine" && job.op === "discard") {
                    const slotDir = fx.path.join(
                      fx.repo,
                      `.t3-skill-quarantine-${job.operationId}`,
                    );
                    const aPath = fx.path.join(slotDir, "a.txt");
                    if (NodeFS.existsSync(aPath)) {
                      NodeFS.rmSync(aPath);
                    }
                    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }));
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      undoOpId = res.operation.opId;
                    }),
                  ),
                finish: (opId, status, details) => {
                  if (
                    cut !== "publish-archive-fails-after-quarantine" &&
                    opId === undoOpId &&
                    status !== "applied"
                  ) {
                    return Effect.fail(sqlErr);
                  }
                  return real.finish(opId, status, details);
                },
              }),
              wrapStore: (real) => ({
                ...real,
                updateCopyPlacementCas: (...args) => {
                  if (cut === "final-commit-rollback-after-discard") {
                    return Effect.fail(sqlErr);
                  }
                  return real.updateCopyPlacementCas(...args);
                },
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const up = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: updateOpId,
              });
              assert.strictEqual(up.status, "ready", cut);
              if (up.status !== "ready") return;
              const res = yield* Effect.result(
                placements.applyCopyUndo({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: up.reviewId,
                  requestId: undoReq,
                }),
              );
              if (cut === "publish-archive-fails-after-quarantine") {
                assert.strictEqual(res._tag, "Success", cut);
                if (res._tag === "Success") {
                  assert.strictEqual(res.success.operation.status, "repair-required", cut);
                }
              }
            }).pipe(Effect.provide(faultLayer));

            assert.strictEqual(restoreCalls, 0, cut);
            assert.isNotNull(undoOpId, cut);

            // Restart and verify settlement + source undoneByOpId stays null + second Undo blocked as active inverse child!
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              yield* executor.classifyOnStart();

              const persisted = yield* journal.findByRequest(SESSION.sessionId, undoReq);
              assert.strictEqual(persisted?.status, "repair-required", cut);
              const source = yield* journal.findById(updateOpId, { includePaths: true });
              assert.isNull(source?.undoneByOpId, cut);

              const secondUndo = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: updateOpId,
              });
              assert.strictEqual(secondUndo.status, "refused", cut);
              if (secondUndo.status === "refused") {
                assert.strictEqual(secondUndo.reason, "target-conflict", cut);
              }
            }).pipe(Effect.provide(fx.buildRuntimeLayer()));
          }

          // Part 2b: Undo Install (after-quarantine-before-marker -> repair-required) & Undo Remove
          // (exclude-only -> partial allowing retry; final commit rollback -> repair-required) crash cuts!
          {
            const fx = yield* createFixture();
            let instOpId!: SkillOperationId;
            let rmOpId!: SkillOperationId;
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const ref = yield* fx.importPackage(library, {
                packageId: "ws-undo-ir-cuts",
                componentId: "uirc",
                skillMd: "---\nname: uirc\ndescription: Undo IR cuts\n---\nBody\n",
              });

              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "UndoInstCut",
                ref,
              });
              assert.strictEqual(p1.status, "ready");
              if (p1.status !== "ready") return;
              instOpId = (yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make("uirc-inst-1"),
              })).operation.opId;

              const p2 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "UndoRmCut",
                ref,
              });
              assert.strictEqual(p2.status, "ready");
              if (p2.status !== "ready") return;
              const inst2 = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p2.reviewId,
                requestId: SkillOperationRequestId.make("uirc-inst-2"),
              });
              const pid2 = Option.getOrThrow(
                yield* store.findPlacementByLastOperationId(inst2.operation.opId),
              ).placement.placementId;
              const rmP = yield* placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: pid2,
              });
              assert.strictEqual(rmP.status, "ready");
              if (rmP.status !== "ready") return;
              rmOpId = (yield* placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: rmP.reviewId,
                requestId: SkillOperationRequestId.make("uirc-rm-2"),
              })).operation.opId;
            }).pipe(Effect.provide(fx.defaultLayer));

            const sqlErr = new SqlError.SqlError({
              reason: new SqlError.UnknownError({ cause: new Error("cut"), message: "cut" }),
            });

            // 1. Undo Install cut after quarantine before marker -> repair-required on restart.
            let instRestoreCalls = 0;
            const instUndoReq = SkillOperationRequestId.make("uirc-undo-inst-cut");
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const up = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: instOpId,
              });
              assert.strictEqual(up.status, "ready");
              if (up.status !== "ready") return;
              yield* Effect.result(
                placements.applyCopyUndo({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: up.reviewId,
                  requestId: instUndoReq,
                }),
              );
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  wrapWorker: (real) => ({
                    ...real,
                    restore: (...args) => {
                      instRestoreCalls += 1;
                      return real.restore(...args);
                    },
                  }),
                  wrapJournal: (real) => ({
                    ...real,
                    markStepDone: () => Effect.fail(sqlErr),
                    finish: () => Effect.fail(sqlErr),
                  }),
                }),
              ),
            );
            assert.strictEqual(instRestoreCalls, 0);

            // 2. Undo Remove cut after exclude marker -> partial (source undoneByOpId stays null, retry succeeds!).
            const commonGitDir = runGit(
              fx.repo,
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            );
            NodeFS.writeFileSync(fx.path.join(commonGitDir, "info", "exclude"), "# cleared\n");
            const rmUndoPartialReq = SkillOperationRequestId.make("uirc-undo-rm-partial");
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const up = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: rmOpId,
              });
              assert.strictEqual(up.status, "ready");
              if (up.status !== "ready") return;
              assert.deepStrictEqual(up.steps, ["ensure-git-exclude", "publish-archive"]);
              const res = yield* placements.applyCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: up.reviewId,
                requestId: rmUndoPartialReq,
              });
              assert.strictEqual(res.operation.status, "partial");
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  wrapWorker: (real) => ({
                    ...real,
                    publishArchive: () =>
                      Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" })),
                  }),
                }),
              ),
            );

            // 3. Undo Remove retry after partial hits final commit rollback after publish-archive -> repair-required on restart!
            const rmUndoRollbackReq = SkillOperationRequestId.make("uirc-undo-rm-rollback");
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const up = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: rmOpId,
              });
              assert.strictEqual(up.status, "ready");
              if (up.status !== "ready") return;
              yield* Effect.result(
                placements.applyCopyUndo({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: up.reviewId,
                  requestId: rmUndoRollbackReq,
                }),
              );
            }).pipe(
              Effect.provide(
                fx.buildRuntimeLayer({
                  wrapStore: (real) => ({
                    ...real,
                    insertCopyPlacement: () => Effect.fail(sqlErr),
                  }),
                  wrapJournal: (real) => ({
                    ...real,
                    finish: (opId, status, details) =>
                      status !== "applied"
                        ? Effect.fail(sqlErr)
                        : real.finish(opId, status, details),
                  }),
                }),
              ),
            );

            // Fresh restart settles both pending rows to repair-required, verifies exact marked
            // prefixes, disk state, and retained claims, and keeps source undoneByOpId null.
            yield* Effect.gen(function* () {
              const executor = yield* Executor.SkillOperationExecutor;
              const journal = yield* Journal.SkillOperationJournal;
              const sql = yield* SqlClient.SqlClient;
              yield* executor.classifyOnStart();
              const instUndo = yield* journal.findByRequest(SESSION.sessionId, instUndoReq);
              const rmPartial = yield* journal.findByRequest(SESSION.sessionId, rmUndoPartialReq);
              const rmRollback = yield* journal.findByRequest(SESSION.sessionId, rmUndoRollbackReq);
              assert.strictEqual(instUndo?.status, "repair-required");
              assert.deepStrictEqual(
                instUndo?.steps.map((step) => step.state),
                ["pending", "pending"],
              );
              assert.isFalse(
                NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "UndoInstCut")),
              );
              assert.isTrue(
                NodeFS.existsSync(
                  fx.path.join(fx.repo, `.t3-skill-quarantine-${instUndo!.opId}`, "SKILL.md"),
                ),
              );

              assert.strictEqual(rmPartial?.status, "partial");
              assert.deepStrictEqual(
                rmPartial?.steps.map((step) => step.state),
                ["done", "pending"],
              );

              assert.strictEqual(rmRollback?.status, "repair-required");
              assert.deepStrictEqual(
                rmRollback?.steps.map((step) => step.state),
                ["pending"],
              );
              assert.isTrue(
                NodeFS.existsSync(
                  fx.path.join(fx.repo, ".agents", "skills", "UndoRmCut", "SKILL.md"),
                ),
              );

              const [instClaims] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${instUndo!.opId}
              `;
              const [rmPartialClaims] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${rmPartial!.opId}
              `;
              const [rmRollbackClaims] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${rmRollback!.opId}
              `;
              assert.isAbove(instClaims?.count ?? 0, 0);
              assert.strictEqual(rmPartialClaims?.count ?? 0, 0);
              assert.isAbove(rmRollbackClaims?.count ?? 0, 0);

              assert.isNull(
                (yield* journal.findById(instOpId, { includePaths: true }))?.undoneByOpId,
              );
              assert.isNull(
                (yield* journal.findById(rmOpId, { includePaths: true }))?.undoneByOpId,
              );
            }).pipe(Effect.provide(fx.buildRuntimeLayer()));
          }

          // Part 3: Cross-volume Undo Update succeeds across distinct checkout and stateDir devices!
          {
            const fx = yield* createFixture();
            const undoRootPath = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
            const checkoutDev = NodeFS.lstatSync(fx.repo).dev;
            const virtualUndoDev = BigInt(checkoutDev) + 1000n;
            const realUndoRootDev = BigInt(NodeFS.lstatSync(fx.baseDir).dev);
            const undoRootFds = new Set<number>();

            const crossVolumeNative: typeof openSkillTreeNative = (platform, architecture) => {
              const loaded = openSkillTreeNative(platform, architecture);
              const real = loaded.native;
              return {
                ...loaded,
                native: {
                  ...real,
                  openRoot: (rootPath) => {
                    const fd = real.openRoot(rootPath);
                    if (rootPath === undoRootPath || rootPath.startsWith(`${undoRootPath}/`)) {
                      undoRootFds.add(fd);
                    }
                    return fd;
                  },
                  openDirectory: (parentFd, name) => {
                    const fd = real.openDirectory(parentFd, name);
                    if (undoRootFds.has(parentFd)) {
                      undoRootFds.add(fd);
                    }
                    return fd;
                  },
                  close: (fd) => {
                    undoRootFds.delete(fd);
                    real.close(fd);
                  },
                  stat: (fd) => {
                    const s = real.stat(fd);
                    return undoRootFds.has(fd) ? { ...s, dev: virtualUndoDev } : s;
                  },
                  statAt: (dirFd, name) => {
                    const s = real.statAt(dirFd, name);
                    if (s === null) return null;
                    return undoRootFds.has(dirFd) ? { ...s, dev: virtualUndoDev } : s;
                  },
                  rename: (fromDirFd, fromName, toDirFd, toName, mode) => {
                    if (undoRootFds.has(fromDirFd) !== undoRootFds.has(toDirFd)) {
                      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
                    }
                    real.rename(fromDirFd, fromName, toDirFd, toName, mode);
                  },
                },
              };
            };

            const xvolLayer = fx.buildRuntimeLayer({
              loadNative: crossVolumeNative,
              wrapWorker: (real) => ({
                ...real,
                captureTree: (proof, destination, opts) =>
                  real
                    .captureTree(
                      proof,
                      {
                        ...destination,
                        directory: {
                          ...destination.directory,
                          identity: { ...destination.directory.identity, dev: realUndoRootDev },
                        },
                      },
                      opts,
                    )
                    .pipe(
                      Effect.map((result) =>
                        result.kind === "captured"
                          ? {
                              ...result,
                              archive: {
                                ...result.archive,
                                fileIdentity: {
                                  ...result.archive.fileIdentity,
                                  dev: virtualUndoDev,
                                },
                              },
                            }
                          : result,
                      ),
                    ),
                verifyArchive: (archive) =>
                  real.verifyArchive({
                    ...archive,
                    directory: {
                      ...archive.directory,
                      identity: { ...archive.directory.identity, dev: realUndoRootDev },
                    },
                  }),
                publishArchive: (proof, expected, operationId, archive) =>
                  real.publishArchive(proof, expected, operationId, {
                    ...archive,
                    directory: {
                      ...archive.directory,
                      identity: { ...archive.directory.identity, dev: realUndoRootDev },
                    },
                  }),
                dispatch: (job) =>
                  real.dispatch(
                    job.op === "discard" && job.archive !== undefined
                      ? {
                          ...job,
                          archive: {
                            ...job.archive,
                            directory: {
                              ...job.archive.directory,
                              identity: {
                                ...job.archive.directory.identity,
                                dev: realUndoRootDev,
                              },
                            },
                          },
                        }
                      : job,
                  ),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: "ws-xvol-undo",
                componentId: "xvu",
                skillMd: "---\nname: xvu\ndescription: XVol Undo v1\n---\nV1\n",
              });
              const refV2 = yield* fx.importPackage(library, {
                packageId: "ws-xvol-undo",
                componentId: "xvu",
                skillMd: "---\nname: xvu\ndescription: XVol Undo v2\n---\nV2\n",
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "XVolUndoLeaf",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready");
              if (p1.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make("xvu-inst"),
              });
              const pid = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
              const p2 = yield* placements.previewCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                placementId: pid,
                ref: refV2,
              });
              assert.strictEqual(p2.status, "ready");
              if (p2.status !== "ready") return;
              const upd = yield* placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p2.reviewId,
                requestId: SkillOperationRequestId.make("xvu-upd"),
              });
              const up = yield* placements.previewCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                opId: upd.operation.opId,
              });
              assert.strictEqual(up.status, "ready");
              if (up.status !== "ready") return;
              const undoRes = yield* placements.applyCopyUndo({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: up.reviewId,
                requestId: SkillOperationRequestId.make("xvu-undo"),
              });
              assert.strictEqual(undoRes.operation.status, "applied");
              const finalRow = Option.getOrThrow(yield* store.findPlacementById(pid));
              assert.strictEqual(finalRow.placement.revisionId, refV1.revisionId);
            }).pipe(Effect.provide(xvolLayer));
          }
        }),
      ),
  );

  it.live(
    "proves the operation's own adopted archive off-loop before discard and preserves quarantine as repair-required on archive loss across remove, update, undo-install, and undo-update (R-85)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const cases = [
            { mode: "remove", fault: "unreadable" },
            { mode: "update", fault: "wrong-digest" },
            { mode: "undo-install", fault: "missing" },
            { mode: "undo-update", fault: "truncated" },
            { mode: "remove", fault: "worker-lost" },
          ] as const;

          for (const testCase of cases) {
            const label = `${testCase.mode}:${testCase.fault}`;
            const fx = yield* createFixture();
            const workerEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillMutationWorkerMain.ts"),
            ).href;
            const nativeEntry = NodeURL.pathToFileURL(
              fx.path.resolve(import.meta.dirname, "./skillTreeNative.ts"),
            ).href;
            let placementId!: SkillPlacementId;
            let installOpId!: SkillOperationId;
            let updateOpId!: SkillOperationId;
            let refV2!: Awaited<ReturnType<typeof fx.importPackage>> extends Effect.Effect<
              infer R,
              any,
              any
            >
              ? R
              : never;

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: `ws-r85-${testCase.mode}-${testCase.fault}`,
                componentId: "r85",
                skillMd: "---\nname: r85\ndescription: R85 v1\n---\nV1\n",
              });
              refV2 = yield* fx.importPackage(library, {
                packageId: `ws-r85-${testCase.mode}-${testCase.fault}`,
                componentId: "r85",
                skillMd: "---\nname: r85\ndescription: R85 v2\n---\nV2\n",
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R85Skill",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready", label);
              if (p1.status !== "ready") return;
              const installed = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make(`r85-inst-${label}`),
              });
              installOpId = installed.operation.opId;
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;

              if (testCase.mode === "undo-update") {
                const p2 = yield* placements.previewCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  placementId,
                  ref: refV2,
                });
                assert.strictEqual(p2.status, "ready", label);
                if (p2.status !== "ready") return;
                const updated = yield* placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: p2.reviewId,
                  requestId: SkillOperationRequestId.make(`r85-upd-src-${label}`),
                });
                updateOpId = updated.operation.opId;
              }
            }).pipe(Effect.provide(fx.defaultLayer));

            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "R85Skill");
            const editMarker = `local-edit-${label}\n`;
            const hasLocalEdit = testCase.mode === "remove" || testCase.mode === "update";
            if (hasLocalEdit) {
              NodeFS.writeFileSync(fx.path.join(leafDir, "local-note.txt"), editMarker);
            }
            const expectedSkillMd = NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8");
            const originalLeafIno = NodeFS.statSync(leafDir, { bigint: true }).ino;

            let targetOpId: SkillOperationId | null = null;
            let quarantineOrdinal: number | null = null;
            let faultInjected = false;
            let unreadableArchivePath: string | null = null;
            let verifyArchiveCallsAfterQuarantine = 0;
            let discardDispatches = 0;
            let discardCarriedArchive = false;
            let sawWorkerLostExit = false;

            const faultLayer = fx.buildRuntimeLayer({
              ...(testCase.fault === "worker-lost"
                ? {
                    workerConfig: {
                      launch: () => ({
                        command: process.execPath,
                        args: [
                          "--input-type=module",
                          "-e",
                          `import { runSkillMutationWorker } from ${JSON.stringify(workerEntry)};
import { openSkillTreeNative } from ${JSON.stringify(nativeEntry)};
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    let exitOnNextRead = false;
    return {
      ...library,
      native: {
        ...library.native,
        openFile: (dirFd, name) => {
          const fd = library.native.openFile(dirFd, name);
          if (name.endsWith(".bin")) {
            exitOnNextRead = true;
          }
          return fd;
        },
        read: (fd, buf) => {
          if (exitOnNextRead) {
            process.exit(1);
          }
          return library.native.read(fd, buf);
        },
      },
    };
  },
});`,
                        ],
                        cwd: "/",
                        env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                      }),
                      onEvent: (event) => {
                        if (event.type === "exit" && faultInjected) {
                          sawWorkerLostExit = true;
                        }
                      },
                    },
                  }
                : {}),
              wrapWorker: (real) => ({
                ...real,
                verifyArchive: (archive) => {
                  if (faultInjected) {
                    verifyArchiveCallsAfterQuarantine += 1;
                  }
                  return real.verifyArchive(archive);
                },
                dispatch: (job) => {
                  if (job.op === "discard") {
                    discardDispatches += 1;
                    discardCarriedArchive = job.archive !== undefined;
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      targetOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) =>
                  Effect.tap(real.markStepDone(opId, ordinal, receipt), () =>
                    Effect.sync(() => {
                      if (
                        !faultInjected &&
                        targetOpId !== null &&
                        opId === targetOpId &&
                        NodeFS.existsSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${opId}`))
                      ) {
                        faultInjected = true;
                        quarantineOrdinal = ordinal;
                        const archivePath = fx.path.join(
                          fx.baseDir,
                          "userdata",
                          "library",
                          "undo",
                          "v1",
                          opId,
                          `${ordinal}.bin`,
                        );
                        if (testCase.fault === "unreadable") {
                          NodeFS.chmodSync(archivePath, 0o000);
                          unreadableArchivePath = archivePath;
                        } else if (testCase.fault === "wrong-digest") {
                          const bytes = NodeFS.readFileSync(archivePath);
                          bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
                          NodeFS.writeFileSync(archivePath, bytes);
                        } else if (testCase.fault === "truncated") {
                          const bytes = NodeFS.readFileSync(archivePath);
                          NodeFS.writeFileSync(archivePath, bytes.subarray(0, bytes.length - 4));
                        } else if (testCase.fault === "missing") {
                          NodeFS.rmSync(archivePath);
                        }
                      }
                    }),
                  ),
              }),
            });

            try {
              yield* Effect.gen(function* () {
                const placements = yield* SkillPlacements;
                const store = yield* SkillPlacementStore;
                const journal = yield* Journal.SkillOperationJournal;
                const executor = yield* Executor.SkillOperationExecutor;
                yield* executor.classifyOnStart();

                const rowBefore = Option.getOrThrow(yield* store.findPlacementById(placementId));
                let applyResult!: Executor.SkillOperationExecuteResult;

                if (testCase.mode === "remove") {
                  const preview = yield* placements.previewCopyRemove({
                    session: SESSION,
                    environmentId: ENV_ID,
                    placementId,
                    overwriteEdited: true,
                  });
                  assert.strictEqual(preview.status, "ready", label);
                  if (preview.status !== "ready") return;
                  applyResult = yield* placements.applyCopyRemove({
                    session: SESSION,
                    environmentId: ENV_ID,
                    reviewId: preview.reviewId,
                    requestId: SkillOperationRequestId.make(`r85-apply-${label}`),
                  });
                } else if (testCase.mode === "update") {
                  const preview = yield* placements.previewCopyUpdate({
                    session: SESSION,
                    environmentId: ENV_ID,
                    placementId,
                    ref: refV2,
                    overwriteEdited: true,
                  });
                  assert.strictEqual(preview.status, "ready", label);
                  if (preview.status !== "ready") return;
                  applyResult = yield* placements.applyCopyUpdate({
                    session: SESSION,
                    environmentId: ENV_ID,
                    reviewId: preview.reviewId,
                    requestId: SkillOperationRequestId.make(`r85-apply-${label}`),
                  });
                } else {
                  const sourceOpId = testCase.mode === "undo-install" ? installOpId : updateOpId;
                  const preview = yield* placements.previewCopyUndo({
                    session: SESSION,
                    environmentId: ENV_ID,
                    opId: sourceOpId,
                  });
                  assert.strictEqual(preview.status, "ready", label);
                  if (preview.status !== "ready") return;
                  applyResult = yield* placements.applyCopyUndo({
                    session: SESSION,
                    environmentId: ENV_ID,
                    reviewId: preview.reviewId,
                    requestId: SkillOperationRequestId.make(`r85-apply-${label}`),
                  });
                }

                assert.isTrue(faultInjected, label);
                assert.isNotNull(quarantineOrdinal, label);
                assert.strictEqual(verifyArchiveCallsAfterQuarantine, 0, label);
                assert.strictEqual(discardDispatches, 1, label);
                assert.isTrue(discardCarriedArchive, label);
                if (testCase.fault === "worker-lost") {
                  assert.isTrue(sawWorkerLostExit, label);
                }
                assert.strictEqual(applyResult.operation.status, "repair-required", label);

                const quarantineDir = fx.path.join(
                  fx.repo,
                  `.t3-skill-quarantine-${applyResult.operation.opId}`,
                );
                assert.isTrue(NodeFS.existsSync(quarantineDir), label);
                assert.strictEqual(
                  NodeFS.statSync(quarantineDir, { bigint: true }).ino,
                  originalLeafIno,
                  label,
                );
                assert.strictEqual(
                  NodeFS.readFileSync(fx.path.join(quarantineDir, "SKILL.md"), "utf8"),
                  expectedSkillMd,
                  label,
                );
                if (hasLocalEdit) {
                  assert.strictEqual(
                    NodeFS.readFileSync(fx.path.join(quarantineDir, "local-note.txt"), "utf8"),
                    editMarker,
                    label,
                  );
                }

                // Placement row must remain untouched while repair is owed.
                const rowAfter = Option.getOrThrow(yield* store.findPlacementById(placementId));
                assert.strictEqual(
                  rowAfter.placement.rowVersion,
                  rowBefore.placement.rowVersion,
                  label,
                );
                assert.strictEqual(
                  rowAfter.placement.revisionId,
                  rowBefore.placement.revisionId,
                  label,
                );

                if (testCase.mode === "undo-install" || testCase.mode === "undo-update") {
                  const sourceOpId = testCase.mode === "undo-install" ? installOpId : updateOpId;
                  const sourceRow = yield* journal.findById(sourceOpId, { includePaths: false });
                  assert.isNull(sourceRow?.undoneByOpId ?? null, label);
                }
              }).pipe(Effect.provide(faultLayer));
            } finally {
              if (unreadableArchivePath !== null && NodeFS.existsSync(unreadableArchivePath)) {
                NodeFS.chmodSync(unreadableArchivePath, 0o600);
              }
            }
          }
        }),
      ),
  );

  it.live(
    "retains the source removal row, undo relationship, and archive across settlement and fresh restart when Undo Remove crashes during first stage write past retention cut-off (R-84)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let sourceOpId!: SkillOperationId;

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const ref = yield* fx.importPackage(library, {
              packageId: "ws-r84-undo-remove",
              componentId: "r84rm",
              skillMd: "---\nname: r84rm\ndescription: R84 Remove\n---\nOriginal\n",
            });
            const pInst = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "R84RemoveSkill",
              ref,
            });
            assert.strictEqual(pInst.status, "ready");
            if (pInst.status !== "ready") return;
            yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pInst.reviewId,
              requestId: SkillOperationRequestId.make("r84-inst"),
            });
            const placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
              .placementId;

            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "R84RemoveSkill");
            NodeFS.writeFileSync(fx.path.join(leafDir, "local-work.txt"), "precious-local-edit\n");

            const pRem = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              overwriteEdited: true,
            });
            assert.strictEqual(pRem.status, "ready");
            if (pRem.status !== "ready") return;
            const removed = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pRem.reviewId,
              requestId: SkillOperationRequestId.make("r84-rem"),
            });
            assert.strictEqual(removed.operation.status, "applied");
            sourceOpId = removed.operation.opId;
          }).pipe(Effect.provide(fx.defaultLayer));

          let sawWorkerExit = false;
          let insertedRetentionFiller = false;
          let activeSql!: SqlClient.SqlClient;
          const workerEntry = NodeURL.pathToFileURL(
            fx.path.resolve(import.meta.dirname, "./skillMutationWorkerMain.ts"),
          ).href;
          const nativeEntry = NodeURL.pathToFileURL(
            fx.path.resolve(import.meta.dirname, "./skillTreeNative.ts"),
          ).href;
          const crashLayer = fx.buildRuntimeLayer({
            workerConfig: {
              launch: () => ({
                command: process.execPath,
                args: [
                  "--input-type=module",
                  "-e",
                  `import { runSkillMutationWorker } from ${JSON.stringify(workerEntry)};
import { openSkillTreeNative } from ${JSON.stringify(nativeEntry)};
let staged = false;
await runSkillMutationWorker({
  loadNative: (...args) => {
    const library = openSkillTreeNative(...args);
    return {
      ...library,
      native: {
        ...library.native,
        mkdir: (dirFd, name, mode) => {
          if (name.startsWith(".t3-skill-stage-")) {
            staged = true;
          }
          return library.native.mkdir(dirFd, name, mode);
        },
        write: (fd, buf) => {
          if (staged) {
            process.exit(1);
          }
          return library.native.write(fd, buf);
        },
      },
    };
  },
});`,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
              onEvent: (event) => {
                if (event.type === "exit") {
                  sawWorkerExit = true;
                }
              },
            },
            wrapWorker: (real) => ({
              ...real,
              publishArchive: (...args) =>
                Effect.gen(function* () {
                  // Push sourceOpId past the 100-row retention cut-off while Undo Remove is pending
                  // (after reserve committed) so settlement into repair-required runs eviction with
                  // sourceOpId older than 100 newer finished rows.
                  if (!insertedRetentionFiller) {
                    insertedRetentionFiller = true;
                    const baseTime = (yield* Clock.currentTimeMillis) + 10_000;
                    yield* activeSql`
                      WITH RECURSIVE filler(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM filler WHERE i < 105)
                      INSERT INTO skill_operations (
                        op_id, issuer_session_id, request_id, target_identity, operation_kind,
                        schema_version, status, precondition_digest, plan_json, reserved_bytes,
                        created_at, finished_at
                      )
                      SELECT printf('c3%030x', i), 'fixture', 'r84-rm-fill:' || i, 'r84-rm-fill:' || i,
                        'update', 1, 'conflict', ${"c".repeat(64)}, '{}', 0, ${baseTime} + i, ${baseTime} + 1000 + i
                      FROM filler
                    `.pipe(Effect.orDie);
                  }
                  return yield* real.publishArchive(...args);
                }),
            }),
          });

          const undoReqId = SkillOperationRequestId.make("r84-undo-remove-crash");
          const archivePath = fx.path.join(
            fx.baseDir,
            "userdata",
            "library",
            "undo",
            "v1",
            sourceOpId,
            "0.bin",
          );

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const journal = yield* Journal.SkillOperationJournal;
            const executor = yield* Executor.SkillOperationExecutor;
            activeSql = yield* SqlClient.SqlClient;
            yield* executor.classifyOnStart();

            const preview = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: sourceOpId,
            });
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") return;

            const applied = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: preview.reviewId,
              requestId: undoReqId,
            });
            assert.isTrue(sawWorkerExit);
            assert.strictEqual(applied.operation.status, "repair-required");

            // Immediately after live settlement: source row, relationship, and archive must survive.
            const sourceAfterSettle = yield* journal.findById(sourceOpId, { includePaths: false });
            const childAfterSettle = yield* journal.findByRequest(SESSION.sessionId, undoReqId);
            assert.deepStrictEqual(
              {
                status: childAfterSettle?.status,
                source: sourceAfterSettle?.status ?? null,
                relationship: childAfterSettle?.undoOfOpId ?? null,
                archive: NodeFS.existsSync(archivePath),
              },
              {
                status: "repair-required",
                source: "applied",
                relationship: sourceOpId,
                archive: true,
              },
            );
          }).pipe(Effect.provide(crashLayer));

          // After fresh restart (classifyOnStart + eviction sweep): source row and archive still survive.
          yield* Effect.gen(function* () {
            const journal = yield* Journal.SkillOperationJournal;
            const executor = yield* Executor.SkillOperationExecutor;
            const worker = yield* Worker.SkillMutationWorker;
            yield* executor.classifyOnStart();

            const sourceAfterRestart = yield* journal.findById(sourceOpId, { includePaths: false });
            const childAfterRestart = yield* journal.findByRequest(SESSION.sessionId, undoReqId);
            assert.deepStrictEqual(
              {
                status: childAfterRestart?.status,
                source: sourceAfterRestart?.status ?? null,
                relationship: childAfterRestart?.undoOfOpId ?? null,
                archive: NodeFS.existsSync(archivePath),
              },
              {
                status: "repair-required",
                source: "applied",
                relationship: sourceOpId,
                archive: true,
              },
            );
            // Verify saved bytes are intact and decodable off-loop.
            const located = yield* journal.locateUndo(sourceOpId, "filesystem", "undo");
            assert.isNotNull(located.locators[0]);
            const verified = yield* worker.verifyArchive(located.locators[0]!);
            assert.strictEqual(verified.ok, true);
          }).pipe(Effect.provide(fx.buildRuntimeLayer()));
        }),
      ),
  );

  it.live(
    "enforces fresh-proof owned-Git exclude verification immediately before discard and preserves quarantine as repair-required on exclude drift across remove, update, undo-install, and undo-update (R-86)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const modes = ["remove", "update", "undo-install", "undo-update"] as const;

          for (const mode of modes) {
            const fx = yield* createFixture();
            let placementId!: SkillPlacementId;
            let installOpId!: SkillOperationId;
            let updateOpId!: SkillOperationId;
            let refV2!: Awaited<ReturnType<typeof fx.importPackage>> extends Effect.Effect<
              infer R,
              any,
              any
            >
              ? R
              : never;

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();

              const refV1 = yield* fx.importPackage(library, {
                packageId: `ws-r86-${mode}`,
                componentId: "r86",
                skillMd: "---\nname: r86\ndescription: R86 v1\n---\nV1\n",
              });
              refV2 = yield* fx.importPackage(library, {
                packageId: `ws-r86-${mode}`,
                componentId: "r86",
                skillMd: "---\nname: r86\ndescription: R86 v2\n---\nV2\n",
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R86Skill",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready", mode);
              if (p1.status !== "ready") return;
              const installed = yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make(`r86-inst-${mode}`),
              });
              installOpId = installed.operation.opId;
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;

              if (mode === "undo-update") {
                const p2 = yield* placements.previewCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  placementId,
                  ref: refV2,
                });
                assert.strictEqual(p2.status, "ready", mode);
                if (p2.status !== "ready") return;
                const updated = yield* placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: p2.reviewId,
                  requestId: SkillOperationRequestId.make(`r86-upd-src-${mode}`),
                });
                updateOpId = updated.operation.opId;
              }
            }).pipe(Effect.provide(fx.defaultLayer));

            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "R86Skill");
            const editMarker = `r86-local-edit-${mode}\n`;
            const hasLocalEdit = mode === "remove" || mode === "update";
            if (hasLocalEdit) {
              NodeFS.writeFileSync(fx.path.join(leafDir, "local-note.txt"), editMarker);
            }
            const expectedSkillMd = NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8");
            // Tamper right before discard: ordinal 0 for 2-step remove/undo-install, ordinal 1 for 3-step update/undo-update.
            const triggerOrdinal = mode === "remove" || mode === "undo-install" ? 0 : 1;
            const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");

            let targetOpId: SkillOperationId | null = null;
            let excludeTampered = false;
            let discardDispatches = 0;

            const faultLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) => {
                  if (job.op === "discard") {
                    discardDispatches += 1;
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      targetOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) =>
                  Effect.tap(real.markStepDone(opId, ordinal, receipt), () =>
                    Effect.sync(() => {
                      if (
                        !excludeTampered &&
                        targetOpId !== null &&
                        opId === targetOpId &&
                        ordinal === triggerOrdinal
                      ) {
                        excludeTampered = true;
                        NodeFS.writeFileSync(excludePath, "# drifted exclude rules\n");
                      }
                    }),
                  ),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const journal = yield* Journal.SkillOperationJournal;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();

              const rowBefore = Option.getOrThrow(yield* store.findPlacementById(placementId));
              let applyResult!: Executor.SkillOperationExecuteResult;

              if (mode === "remove") {
                const preview = yield* placements.previewCopyRemove({
                  session: SESSION,
                  environmentId: ENV_ID,
                  placementId,
                  overwriteEdited: true,
                });
                assert.strictEqual(preview.status, "ready", mode);
                if (preview.status !== "ready") return;
                assert.deepStrictEqual(
                  preview.steps,
                  ["quarantine-copy", "discard-quarantine"],
                  mode,
                );
                applyResult = yield* placements.applyCopyRemove({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: SkillOperationRequestId.make("r86-apply-remove"),
                });
              } else if (mode === "update") {
                const preview = yield* placements.previewCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  placementId,
                  ref: refV2,
                  overwriteEdited: true,
                });
                assert.strictEqual(preview.status, "ready", mode);
                if (preview.status !== "ready") return;
                assert.deepStrictEqual(
                  preview.steps,
                  ["quarantine-copy", "publish-copy", "discard-quarantine"],
                  mode,
                );
                applyResult = yield* placements.applyCopyUpdate({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: SkillOperationRequestId.make("r86-apply-update"),
                });
              } else {
                const sourceOpId = mode === "undo-install" ? installOpId : updateOpId;
                const preview = yield* placements.previewCopyUndo({
                  session: SESSION,
                  environmentId: ENV_ID,
                  opId: sourceOpId,
                });
                assert.strictEqual(preview.status, "ready", mode);
                if (preview.status !== "ready") return;
                applyResult = yield* placements.applyCopyUndo({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: preview.reviewId,
                  requestId: SkillOperationRequestId.make(`r86-apply-${mode}`),
                });
              }

              assert.isTrue(excludeTampered, mode);
              assert.strictEqual(discardDispatches, 0, mode);
              assert.strictEqual(applyResult.operation.status, "repair-required", mode);

              const quarantineDir = fx.path.join(
                fx.repo,
                `.t3-skill-quarantine-${applyResult.operation.opId}`,
              );
              assert.isTrue(NodeFS.existsSync(quarantineDir), mode);
              assert.strictEqual(
                NodeFS.readFileSync(fx.path.join(quarantineDir, "SKILL.md"), "utf8"),
                expectedSkillMd,
                mode,
              );
              if (hasLocalEdit) {
                assert.strictEqual(
                  NodeFS.readFileSync(fx.path.join(quarantineDir, "local-note.txt"), "utf8"),
                  editMarker,
                  mode,
                );
              }

              const rowAfter = Option.getOrThrow(yield* store.findPlacementById(placementId));
              assert.strictEqual(
                rowAfter.placement.rowVersion,
                rowBefore.placement.rowVersion,
                mode,
              );
              if (mode === "undo-install" || mode === "undo-update") {
                const sourceOpId = mode === "undo-install" ? installOpId : updateOpId;
                const sourceRow = yield* journal.findById(sourceOpId, { includePaths: false });
                assert.isNull(sourceRow?.undoneByOpId ?? null, mode);
              }
            }).pipe(Effect.provide(faultLayer));
          }
        }),
      ),
  );

  it.live(
    "keeps quarantine intact as repair-required when owned-Git exclude block is removed during pre-discard archive prep, and dispatches discard with archive immediately after final Git gate (R-85, R-86)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;

          // Part 1 (QA P2-1 seam): reviewed removal in a registered checkout with existing effective
          // exclude block (2-step plan: quarantine, discard). Removing the exclude block during
          // archive-locator / archive-verification prep before discard MUST be caught by the final
          // Git gate: zero discard dispatch, intact quarantine slot, repair-required.
          {
            const fx = yield* createFixture();
            let placementId!: SkillPlacementId;
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: "ws-r85-git-seam",
                componentId: "r85-git-seam",
                skillMd: "---\nname: r85-git-seam\ndescription: R85 Git seam\n---\nV1\n",
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R85GitSeam",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready");
              if (p1.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make("r85-git-seam-inst"),
              });
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
            }).pipe(Effect.provide(fx.defaultLayer));

            const leafDir = fx.path.join(fx.repo, ".agents", "skills", "R85GitSeam");
            const editNote = "git-seam-local-edit\n";
            NodeFS.writeFileSync(fx.path.join(leafDir, "local-note.txt"), editNote);
            const expectedSkillMd = NodeFS.readFileSync(fx.path.join(leafDir, "SKILL.md"), "utf8");
            const originalLeafIno = NodeFS.statSync(leafDir, { bigint: true }).ino;
            const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");

            let targetOpId: SkillOperationId | null = null;
            let quarantineDone = false;
            let excludeRemovedAtSeam = false;
            let verifyArchiveCallsDuringDiscard = 0;
            let discardDispatches = 0;

            const removeExcludeOnce = () => {
              if (!excludeRemovedAtSeam) {
                excludeRemovedAtSeam = true;
                NodeFS.writeFileSync(excludePath, "# exclude block removed during archive prep\n");
              }
            };

            const seamLayer = fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                verifyArchive: (archive) => {
                  if (quarantineDone) {
                    verifyArchiveCallsDuringDiscard += 1;
                    removeExcludeOnce();
                  }
                  return real.verifyArchive(archive);
                },
                dispatch: (job) => {
                  if (job.op === "discard") {
                    discardDispatches += 1;
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      targetOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) =>
                  Effect.tap(real.markStepDone(opId, ordinal, receipt), () =>
                    Effect.sync(() => {
                      if (targetOpId !== null && opId === targetOpId && ordinal === 0) {
                        quarantineDone = true;
                      }
                    }),
                  ),
                locateUndo: (opId, expectedClass, purpose) =>
                  Effect.tap(real.locateUndo(opId, expectedClass, purpose), () =>
                    Effect.sync(() => {
                      if (
                        quarantineDone &&
                        targetOpId !== null &&
                        opId === targetOpId &&
                        purpose === "continuation"
                      ) {
                        removeExcludeOnce();
                      }
                    }),
                  ),
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();

              const preview = yield* placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId,
                overwriteEdited: true,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;
              assert.deepStrictEqual(preview.steps, ["quarantine-copy", "discard-quarantine"]);

              const applied = yield* placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: SkillOperationRequestId.make("r85-git-seam-remove"),
              });

              const quarantineDir = fx.path.join(
                fx.repo,
                `.t3-skill-quarantine-${applied.operation.opId}`,
              );
              assert.isTrue(excludeRemovedAtSeam);
              assert.deepStrictEqual(
                {
                  discarded: discardDispatches > 0,
                  status: applied.operation.status,
                  slotPreserved: NodeFS.existsSync(quarantineDir),
                },
                {
                  discarded: false,
                  status: "repair-required",
                  slotPreserved: true,
                },
              );
              assert.strictEqual(verifyArchiveCallsDuringDiscard, 0);
              assert.strictEqual(discardDispatches, 0);
              assert.strictEqual(
                NodeFS.statSync(quarantineDir, { bigint: true }).ino,
                originalLeafIno,
              );
              assert.strictEqual(
                NodeFS.readFileSync(fx.path.join(quarantineDir, "SKILL.md"), "utf8"),
                expectedSkillMd,
              );
              assert.strictEqual(
                NodeFS.readFileSync(fx.path.join(quarantineDir, "local-note.txt"), "utf8"),
                editNote,
              );
              const rowAfter = Option.getOrThrow(yield* store.findPlacementById(placementId));
              assert.strictEqual(rowAfter.placement.rowVersion, 1);
            }).pipe(Effect.provide(seamLayer));
          }

          // Part 2 (strict ordering proof): on an intact registered Git removal, the discard step
          // resolves the archive locator first, runs the fresh Git gate last before dispatch,
          // awaits zero separate verifyArchive calls, and passes the archive locator inside discard.
          {
            const fx = yield* createFixture();
            let placementId!: SkillPlacementId;
            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const store = yield* SkillPlacementStore;
              const library = yield* PackageLibrary.PackageLibrary;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();
              const refV1 = yield* fx.importPackage(library, {
                packageId: "ws-r85-git-order",
                componentId: "r85-git-order",
                skillMd: "---\nname: r85-git-order\ndescription: R85 Git order\n---\nV1\n",
              });
              const p1 = yield* placements.previewCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                destination: { kind: "registered", projectId: PROJECT_1 },
                leaf: "R85GitOrder",
                ref: refV1,
              });
              assert.strictEqual(p1.status, "ready");
              if (p1.status !== "ready") return;
              yield* placements.applyCopyInstall({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: p1.reviewId,
                requestId: SkillOperationRequestId.make("r85-git-order-inst"),
              });
              placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
                .placementId;
            }).pipe(Effect.provide(fx.defaultLayer));

            let targetOpId: SkillOperationId | null = null;
            let quarantineDone = false;
            let discardCompleted = false;
            const discardEvents: Array<string> = [];
            let discardCarriedArchive = false;

            const orderLayer = fx.buildRuntimeLayer({
              wrapExcludes: (real) => ({
                ...real,
                inspect: (input) => {
                  if (quarantineDone && !discardCompleted) {
                    discardEvents.push("excludes.inspect");
                  }
                  return real.inspect(input);
                },
              }),
              wrapWorker: (real) => ({
                ...real,
                verifyArchive: (archive) => {
                  if (quarantineDone && !discardCompleted) {
                    discardEvents.push("worker.verifyArchive");
                  }
                  return real.verifyArchive(archive);
                },
                dispatch: (job) => {
                  if (job.op === "discard") {
                    discardEvents.push("worker.dispatch:discard");
                    discardCarriedArchive = "archive" in job && job.archive !== undefined;
                    return Effect.tap(real.dispatch(job), () =>
                      Effect.sync(() => {
                        discardCompleted = true;
                      }),
                    );
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (...args) =>
                  Effect.tap(real.reserve(...args), (res) =>
                    Effect.sync(() => {
                      targetOpId = res.operation.opId;
                    }),
                  ),
                markStepDone: (opId, ordinal, receipt) =>
                  Effect.tap(real.markStepDone(opId, ordinal, receipt), () =>
                    Effect.sync(() => {
                      if (targetOpId !== null && opId === targetOpId && ordinal === 0) {
                        quarantineDone = true;
                      }
                    }),
                  ),
                locateUndo: (opId, expectedClass, purpose) => {
                  if (
                    quarantineDone &&
                    !discardCompleted &&
                    targetOpId !== null &&
                    opId === targetOpId &&
                    purpose === "continuation"
                  ) {
                    discardEvents.push("journal.locateUndo");
                  }
                  return real.locateUndo(opId, expectedClass, purpose);
                },
              }),
            });

            yield* Effect.gen(function* () {
              const placements = yield* SkillPlacements;
              const executor = yield* Executor.SkillOperationExecutor;
              yield* executor.classifyOnStart();

              const preview = yield* placements.previewCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                placementId,
              });
              assert.strictEqual(preview.status, "ready");
              if (preview.status !== "ready") return;
              assert.deepStrictEqual(preview.steps, ["quarantine-copy", "discard-quarantine"]);

              const applied = yield* placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: preview.reviewId,
                requestId: SkillOperationRequestId.make("r85-git-order-remove"),
              });
              assert.strictEqual(applied.operation.status, "applied");
              assert.deepStrictEqual(discardEvents, [
                "journal.locateUndo",
                "excludes.inspect",
                "worker.dispatch:discard",
              ]);
              assert.isTrue(discardCarriedArchive);
            }).pipe(Effect.provide(orderLayer));
          }
        }),
      ),
  );

  it.live(
    "refuses a Copy with a single file over the 8 MiB per-file bound with typed preimage-too-large and bound-naming guidance in Preview and seal instead of placement-unavailable (P3-1)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let placementId!: SkillPlacementId;
          let installOpId!: SkillOperationId;
          let refV2!: Awaited<ReturnType<typeof fx.importPackage>> extends Effect.Effect<
            infer R,
            any,
            any
          >
            ? R
            : never;

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-p31-oversize",
              componentId: "p31",
              skillMd: "---\nname: p31\ndescription: P3-1 v1\n---\nV1\n",
            });
            refV2 = yield* fx.importPackage(library, {
              packageId: "ws-p31-oversize",
              componentId: "p31",
              skillMd: "---\nname: p31\ndescription: P3-1 v2\n---\nV2\n",
            });
            const pInst = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "P31Skill",
              ref: refV1,
            });
            assert.strictEqual(pInst.status, "ready");
            if (pInst.status !== "ready") return;
            const installed = yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pInst.reviewId,
              requestId: SkillOperationRequestId.make("p31-inst"),
            });
            installOpId = installed.operation.opId;
            placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
              .placementId;
          }).pipe(Effect.provide(fx.defaultLayer));

          const leafDir = fx.path.join(fx.repo, ".agents", "skills", "P31Skill");
          const hugeFile = fx.path.join(leafDir, "huge.bin");

          // 1. Single >16 MiB file (17 MiB, matching QA's fixture): Preview for Remove, Update, and Undo
          // must refuse with preimage-too-large and guidance naming the 8 MiB per-file limit.
          NodeFS.writeFileSync(hugeFile, Buffer.alloc(17 * 1024 * 1024, 0x42));
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const pRemove = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              overwriteEdited: true,
            });
            assert.strictEqual(pRemove.status, "refused");
            if (pRemove.status === "refused") {
              assert.strictEqual(pRemove.reason, "preimage-too-large");
              assert.isTrue((pRemove.guidance ?? "").includes("8 MiB"));
            }

            const pUpdate = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
              overwriteEdited: true,
            });
            assert.strictEqual(pUpdate.status, "refused");
            if (pUpdate.status === "refused") {
              assert.strictEqual(pUpdate.reason, "preimage-too-large");
              assert.isTrue((pUpdate.guidance ?? "").includes("8 MiB"));
            }

            const pUndo = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: installOpId,
            });
            assert.strictEqual(pUndo.status, "refused");
            if (pUndo.status === "refused") {
              assert.strictEqual(pUndo.reason, "preimage-too-large");
              assert.isTrue((pUndo.guidance ?? "").includes("8 MiB"));
            }
          }).pipe(Effect.provide(fx.defaultLayer));
          NodeFS.rmSync(hugeFile);

          // 2. Single 9 MiB file added after Preview and before seal (proveOwnedCopyForSeal -> worker.observe).
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const journal = yield* Journal.SkillOperationJournal;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const pRemove = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
            });
            assert.strictEqual(pRemove.status, "ready");
            if (pRemove.status !== "ready") return;

            NodeFS.writeFileSync(hugeFile, Buffer.alloc(9 * 1024 * 1024, 0x43));
            const req = SkillOperationRequestId.make("p31-seal-observe");
            const err = yield* Effect.flip(
              placements.applyCopyRemove({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: pRemove.reviewId,
                requestId: req,
              }),
            );
            assert.strictEqual(err.reason, "preimage-too-large");
            assert.isTrue((err.guidance ?? "").includes("8 MiB"));
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
            const undoDir = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
            assert.deepStrictEqual(
              NodeFS.existsSync(undoDir)
                ? NodeFS.readdirSync(undoDir).filter((name) => name.startsWith(".staging-"))
                : [],
              [],
            );
          }).pipe(Effect.provide(fx.defaultLayer));
          NodeFS.rmSync(hugeFile);

          // 3. Single 9 MiB file added right before captureTree inside seal (captureOwnedCopyPreimageInSeal).
          let injectedBeforeCapture = false;
          const captureInjectLayer = fx.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              captureTree: (...args) =>
                Effect.suspend(() => {
                  if (!injectedBeforeCapture) {
                    injectedBeforeCapture = true;
                    NodeFS.writeFileSync(hugeFile, Buffer.alloc(9 * 1024 * 1024, 0x44));
                  }
                  return real.captureTree(...args);
                }),
            }),
          });
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const journal = yield* Journal.SkillOperationJournal;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const pUpdate = yield* placements.previewCopyUpdate({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              ref: refV2,
            });
            assert.strictEqual(pUpdate.status, "ready");
            if (pUpdate.status !== "ready") return;

            const req = SkillOperationRequestId.make("p31-seal-capture");
            const err = yield* Effect.flip(
              placements.applyCopyUpdate({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: pUpdate.reviewId,
                requestId: req,
              }),
            );
            assert.isTrue(injectedBeforeCapture);
            assert.strictEqual(err.reason, "preimage-too-large");
            assert.isTrue((err.guidance ?? "").includes("8 MiB"));
            assert.isUndefined(yield* journal.findByRequest(SESSION.sessionId, req));
            const undoDir = fx.path.join(fx.baseDir, "userdata", "library", "undo", "v1");
            assert.deepStrictEqual(
              NodeFS.existsSync(undoDir)
                ? NodeFS.readdirSync(undoDir).filter((name) => name.startsWith(".staging-"))
                : [],
              [],
            );
          }).pipe(Effect.provide(captureInjectLayer));
          NodeFS.rmSync(hugeFile);
        }),
      ),
  );

  it.live(
    "undoes an Undo Removal that restored a locally edited Copy using classifyCopyTree and decision-driven preimage capture (P3-2 / R-87)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* createFixture();
          let placementId!: SkillPlacementId;
          let undoRemoveOpId!: SkillOperationId;
          const leafDir = fx.path.join(fx.repo, ".agents", "skills", "UndoEditedChain");
          const localEditPath = fx.path.join(leafDir, "local-note.txt");
          const localEditText = "restored-local-edit-p32\n";

          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const store = yield* SkillPlacementStore;
            const library = yield* PackageLibrary.PackageLibrary;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const refV1 = yield* fx.importPackage(library, {
              packageId: "ws-p32-chain",
              componentId: "p32",
              skillMd: "---\nname: p32\ndescription: P3-2 chain\n---\nV1\n",
            });
            const pInst = yield* placements.previewCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              destination: { kind: "registered", projectId: PROJECT_1 },
              leaf: "UndoEditedChain",
              ref: refV1,
            });
            assert.strictEqual(pInst.status, "ready");
            if (pInst.status !== "ready") return;
            yield* placements.applyCopyInstall({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pInst.reviewId,
              requestId: SkillOperationRequestId.make("p32-inst"),
            });
            placementId = (yield* store.listPlacementsByProject(PROJECT_1))[0]!.placement
              .placementId;

            // Add a local edit, remove with overwriteEdited, then Undo Removal to restore the edited tree.
            NodeFS.writeFileSync(localEditPath, localEditText);
            const pRem = yield* placements.previewCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              placementId,
              overwriteEdited: true,
            });
            assert.strictEqual(pRem.status, "ready");
            if (pRem.status !== "ready") return;
            assert.strictEqual(pRem.classification, "edited");
            const removed = yield* placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pRem.reviewId,
              requestId: SkillOperationRequestId.make("p32-rem"),
            });
            assert.strictEqual(removed.operation.status, "applied");

            const pUndoRem = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: removed.operation.opId,
            });
            assert.strictEqual(pUndoRem.status, "ready");
            if (pUndoRem.status !== "ready") return;
            assert.strictEqual(pUndoRem.undoMode, "undo-remove-copy");
            assert.strictEqual(pUndoRem.capturesOwnPreimage, false);
            const undoRemoved = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pUndoRem.reviewId,
              requestId: SkillOperationRequestId.make("p32-undo-rem"),
            });
            assert.strictEqual(undoRemoved.operation.status, "applied");
            assert.isNull(undoRemoved.operation.preimageRef);
            assert.strictEqual(undoRemoved.operation.reservedBytes, 0);
            assert.strictEqual(NodeFS.readFileSync(localEditPath, "utf8"), localEditText);
            undoRemoveOpId = undoRemoved.operation.opId;
          }).pipe(Effect.provide(fx.defaultLayer));

          // Undo the Undo Removal: tree matches publishReceipt but rawFingerprint !== installedFingerprint,
          // so classifyCopyTree classifies it as "edited", Preview & seal capture its own preimage,
          // and reversing that Undo restores the edited Copy without own capture.
          yield* Effect.gen(function* () {
            const placements = yield* SkillPlacements;
            const journal = yield* Journal.SkillOperationJournal;
            const worker = yield* Worker.SkillMutationWorker;
            const executor = yield* Executor.SkillOperationExecutor;
            yield* executor.classifyOnStart();

            const pUndoOfUndoRem = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: undoRemoveOpId,
            });
            assert.strictEqual(pUndoOfUndoRem.status, "ready");
            if (pUndoOfUndoRem.status !== "ready") return;
            assert.strictEqual(pUndoOfUndoRem.undoMode, "undo-install-copy");
            assert.strictEqual(pUndoOfUndoRem.capturesOwnPreimage, true);
            assert.deepStrictEqual(pUndoOfUndoRem.steps, ["quarantine-copy", "discard-quarantine"]);

            const applied = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pUndoOfUndoRem.reviewId,
              requestId: SkillOperationRequestId.make("p32-undo-of-undo-rem"),
            });
            assert.strictEqual(applied.operation.status, "applied");
            assert.isNotNull(applied.operation.preimageRef);
            assert.isAbove(applied.operation.reservedBytes, 0);
            assert.isFalse(NodeFS.existsSync(leafDir));

            const envelope = decodeOperationEnvelope(applied.operation.planJson);
            assert.isTrue(Option.isSome(envelope));
            if (Option.isSome(envelope)) {
              const plan = decodeCopyPersistedPlan(envelope.value.plan);
              assert.isTrue(Option.isSome(plan));
              if (Option.isSome(plan) && plan.value.mode === "undo-install-copy") {
                assert.strictEqual(plan.value.beforeTree.classification, "edited");
              } else {
                assert.fail("expected undo-install-copy persisted plan");
              }
            }

            const located = yield* journal.locateUndo(applied.operation.opId, "filesystem", "undo");
            const verified = yield* worker.verifyArchive(located.locators[0]!);
            assert.strictEqual(verified.ok, true);

            // Reverse one more time: restores the edited Copy via publish-only (capturesOwnPreimage: false).
            const pRestoreAgain = yield* placements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: applied.operation.opId,
            });
            assert.strictEqual(pRestoreAgain.status, "ready");
            if (pRestoreAgain.status !== "ready") return;
            assert.strictEqual(pRestoreAgain.undoMode, "undo-remove-copy");
            assert.strictEqual(pRestoreAgain.capturesOwnPreimage, false);
            const restoredAgain = yield* placements.applyCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: pRestoreAgain.reviewId,
              requestId: SkillOperationRequestId.make("p32-undo-third"),
            });
            assert.strictEqual(restoredAgain.operation.status, "applied");
            assert.isNull(restoredAgain.operation.preimageRef);
            assert.strictEqual(restoredAgain.operation.reservedBytes, 0);
            assert.strictEqual(NodeFS.readFileSync(localEditPath, "utf8"), localEditText);
          }).pipe(Effect.provide(fx.defaultLayer));
        }),
      ),
  );
});
