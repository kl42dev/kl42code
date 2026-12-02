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
import type {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { SkillOperationRequestId } from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
import * as PackageLibrary from "../library/PackageLibrary.ts";
import { SKILL_MATERIALIZATION_LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import { SkillPlacementStore } from "./SkillPlacementStore.ts";
import { SkillPlacements } from "./SkillPlacements.ts";
import { verifyCopyProvenance, type CopyProvenanceFileInput } from "./skillCopyProvenance.ts";
import { makeCopyStartupObserver } from "./skillCopyRecovery.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";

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

    const journalLayer = layerOptions?.wrapJournal
      ? Layer.effect(
          Journal.SkillOperationJournal,
          Effect.gen(function* () {
            const real = yield* Journal.SkillOperationJournal;
            const sql = yield* SqlClient.SqlClient;
            return layerOptions.wrapJournal!(real, sql);
          }),
        ).pipe(Layer.provide(Journal.layer))
      : Journal.layer;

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
        },
      })),
    );

    return SkillPlacements.layer.pipe(
      Layer.provideMerge(Executor.layer),
      Layer.provideMerge(Startup.layer),
      Layer.provide(startupConfig),
      Layer.provideMerge(core),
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

describe("SkillPlacements (C3 Copy install)", () => {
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
                      if (result.kind === "tree") {
                        for (const entry of result.entries) {
                          if (entry.kind === "file") {
                            observedTreeBytes += Number(entry.size);
                          }
                        }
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
                    if (cut === "sql") return yield* Effect.fail(sqlErr);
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
                    return yield* Effect.fail(sqlErr);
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
