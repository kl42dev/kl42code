// @effect-diagnostics nodeBuiltinImport:off -- Real Git, native FFI, and SQLite fixtures for Copy explicit repair.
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
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { SkillOperationRequestId, type SkillOperationId } from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as PackageLibrary from "../library/PackageLibrary.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import {
  type SkillPlacementId,
  SkillPlacementStore,
  SkillPlacementStoreError,
} from "./SkillPlacementStore.ts";
import { SkillPlacements } from "./SkillPlacements.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import { makeCombinedCopyStartupObserver } from "./skillOperationRepair.ts";

const ENV_ID = EnvironmentId.make("env-c4-repair-test");
const PROJECT_1 = ProjectId.make("project-c4-repair-1");
const AT = "2026-12-01T12:00:00.000Z";
const SESSION: Target.SkillMutationSession = {
  sessionId: AuthSessionId.make("session-c4-repair"),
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
  NodeFS.writeFileSync(`${dir}/README.md`, "# repair fixture\n");
  runGit(dir, "add", "README.md");
  runGit(dir, "commit", "-qm", "Initial commit");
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

const createRepairFixture = Effect.fn("SkillOperationRepairTest.createFixture")(
  function* (options?: { readonly separateStateBase?: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-c4-repair-" }));
    const stateRoot = options?.separateStateBase
      ? yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-c4-repair-state-" }))
      : root;
    const home = path.join(root, "home");
    const baseDir = path.join(stateRoot, "t3");
    const repo = path.join(root, "repo");
    const dbPath = path.join(stateRoot, "statev2.sqlite");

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
            title: "Repair Project",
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

    let pkgCounter = 0;

    const buildRuntimeLayer = (layerOptions?: {
      readonly wrapWorker?: (
        real: Worker.SkillMutationWorker["Service"],
      ) => Worker.SkillMutationWorker["Service"];
      readonly wrapStore?: (real: SkillPlacementStore["Service"]) => SkillPlacementStore["Service"];
      readonly wrapExcludes?: (
        real: Excludes.GitSkillExcludes["Service"],
      ) => Excludes.GitSkillExcludes["Service"];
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

      const lowerCore = Layer.mergeAll(
        Journal.layer,
        Reviews.layer,
        workerLayer,
        Target.layer,
        excludesLayer,
        placementStoreLayer,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(projectStoreLayer, projectionStoreLayer, taskFolderStoreLayer),
        ),
      );

      const startupConfig = Layer.effect(
        Startup.SkillOperationExecutorConfig,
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

      const executorLayer = Executor.layer.pipe(
        Layer.provideMerge(Startup.layer),
        Layer.provide(startupConfig),
        Layer.provideMerge(lowerCore),
      );

      const libraryLayer = PackageLibrary.layer;
      const placementsLayer = SkillPlacements.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(executorLayer, libraryLayer)),
      );

      const platformLayer = Layer.mergeAll(
        ServerConfig.layerTest(repo, baseDir),
        Layer.succeed(HostProcess.HomeDirectory, home),
        VcsProcess.layer,
        NodeCrypto.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      return placementsLayer.pipe(Layer.provideMerge(sqlite), Layer.provideMerge(platformLayer));
    };

    const importSkillPackage = (spec: PackageSpec) =>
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
          NodeFS.writeFileSync(full, file.bytes, { mode: file.executable ? 0o755 : 0o644 });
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
      readonly destination: Target.SkillMutationDestination;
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
          session: SESSION,
          environmentId: ENV_ID,
          destination: input.destination,
          leaf: input.leaf,
          ref: input.ref,
        });
        assert.strictEqual(preview.status, "ready");
        if (preview.status !== "ready") throw new Error("install preview refused");
        const applied = yield* placements.applyCopyInstall({
          session: SESSION,
          environmentId: ENV_ID,
          reviewId: preview.reviewId,
          requestId: SkillOperationRequestId.make(input.requestId),
        });
        assert.strictEqual(applied.operation.status, "applied");
        const store = yield* SkillPlacementStore;
        const foundOpt = yield* store.findPlacementByLastOperationId(applied.operation.opId);
        assert.isTrue(Option.isSome(foundOpt));
        return {
          opId: applied.operation.opId,
          placementId: Option.getOrThrow(foundOpt).placement.placementId,
        };
      });

    const stateDir = path.join(baseDir, "userdata");
    const undoRoot = path.join(stateDir, "library", "undo", "v1");

    return {
      root,
      home,
      repo,
      baseDir,
      stateDir,
      undoRoot,
      dbPath,
      rows,
      path,
      fs,
      buildRuntimeLayer,
      importSkillPackage,
      installSkillCopy,
    };
  },
);

const runLayer = Layer.merge(NodeServices.layer, NodeCrypto.layer);

describe("skillOperationRepair — Repair 1 (Intact quarantine restore)", () => {
  it.live(
    "restores intact quarantine across Remove, Update, Undo-Install, and Undo-Update (including when saved archive is lost under R-85 and after R-86 exclude drift)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const leaf = "restore-demo";
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);
        const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");

        let blockDiscard = false;
        let blockPublishCopy = false;
        let blockPublishArchive = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v1Ref = yield* fx.importSkillPackage({
            packageId: "pkg-restore-v1",
            componentId: "restore-demo",
            skillMd: "---\nname: restore-demo\ndescription: v1\n---\n# v1\n",
            supportFiles: [{ path: "bin/run.sh", bytes: "#!/bin/sh\necho v1\n", executable: true }],
          });
          const v2Ref = yield* fx.importSkillPackage({
            packageId: "pkg-restore-v2",
            componentId: "restore-demo",
            skillMd: "---\nname: restore-demo\ndescription: v2\n---\n# v2\n",
          });

          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf,
            ref: v1Ref,
            requestId: "req-rep1-install",
          });
          const originalInode = NodeFS.lstatSync(leafPath, { bigint: true });

          // 1. Remove stops right after quarantine-copy (discard fails), leaving intact quarantine and absent leaf.
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-remove-cut"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          const remOpId = remRes.operation.opId;
          const quarantinePath = fx.path.join(fx.repo, `.t3-skill-quarantine-${remOpId}`);
          assert.isTrue(NodeFS.existsSync(quarantinePath));
          assert.isFalse(NodeFS.existsSync(leafPath));

          // Simulate lost saved archive (R-85) AND Git exclude drift (R-86): intact quarantine restore MUST still succeed!
          NodeFS.rmSync(fx.path.join(fx.undoRoot, remOpId), { recursive: true, force: true });
          NodeFS.writeFileSync(excludePath, "# cleared exclude\n");

          const repPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: remOpId,
            disposition: "restore",
          });
          assert.strictEqual(repPrev.status, "ready");
          if (repPrev.status !== "ready") return;
          assert.strictEqual(repPrev.disposition, "restore");
          assert.strictEqual(repPrev.finishDisposition, "restored");
          assert.deepStrictEqual(repPrev.steps, ["ensure-git-exclude", "restore-quarantine"]);

          const repApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: repPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-restore-1"),
          });
          assert.strictEqual(repApplied.operation.status, "applied");
          assert.strictEqual(repApplied.operation.repairsOpId, remOpId);

          // Exact original inode and bytes are back, quarantine is gone, placement row reconciled, parent retired, claims cleared!
          assert.isFalse(NodeFS.existsSync(quarantinePath));
          const restoredInode = NodeFS.lstatSync(leafPath, { bigint: true });
          assert.strictEqual(restoredInode.dev, originalInode.dev);
          assert.strictEqual(restoredInode.ino, originalInode.ino);
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "bin", "run.sh"), "utf8"),
            "#!/bin/sh\necho v1\n",
          );
          const placementAfterOpt = yield* store.findPlacementById(installed.placementId);
          assert.isTrue(Option.isSome(placementAfterOpt));
          const placementAfter = Option.getOrThrow(placementAfterOpt);
          assert.strictEqual(placementAfter.placement.rowVersion, 2);
          assert.strictEqual(placementAfter.placement.lastOperationId, repApplied.operation.opId);
          const retiredParent = yield* journal.findById(remOpId, { includePaths: true });
          assert.strictEqual(retiredParent?.status, "retired");
          assert.isNull(retiredParent?.details?.preimageRef);
          assert.strictEqual(retiredParent?.details?.reservedBytes, 0);
          const [remainingClaims] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM skill_operation_claims
          `;
          assert.strictEqual(remainingClaims?.n, 0);

          // 2. Update stops after quarantine-copy (before publish-copy) -> restore brings exact v1 back!
          blockPublishCopy = true;
          const updPrev = yield* placements.previewCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
            ref: v2Ref,
          });
          assert.strictEqual(updPrev.status, "ready");
          if (updPrev.status !== "ready") return;
          const updRes = yield* placements.applyCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: updPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-update-cut"),
          });
          blockPublishCopy = false;
          assert.strictEqual(updRes.operation.status, "repair-required");

          const updRepPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: updRes.operation.opId,
            disposition: "restore",
          });
          assert.strictEqual(updRepPrev.status, "ready");
          if (updRepPrev.status !== "ready") return;
          assert.deepStrictEqual(updRepPrev.steps, ["restore-quarantine"]);
          const updRepApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: updRepPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-restore-upd"),
          });
          assert.strictEqual(updRepApplied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(updRes.operation.opId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, updRes.operation.opId)));
          assert.strictEqual(NodeFS.lstatSync(leafPath, { bigint: true }).ino, originalInode.ino);

          // 3. Undo-Install on a fresh leaf stops right after quarantine-copy (before discard) ->
          // intact restore brings the freshly installed tree back with its exact inode!
          const freshLeaf = "restore-undo-inst";
          const freshLeafPath = fx.path.join(fx.repo, ".agents", "skills", freshLeaf);
          const freshInstalled = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: freshLeaf,
            ref: v1Ref,
            requestId: "req-rep1-install-fresh",
          });
          const freshInode = NodeFS.lstatSync(freshLeafPath, { bigint: true });

          blockDiscard = true;
          const undoInstPrev = yield* placements.previewCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            opId: freshInstalled.opId,
          });
          assert.strictEqual(undoInstPrev.status, "ready");
          if (undoInstPrev.status !== "ready") return;
          const undoInstRes = yield* placements.applyCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undoInstPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-undo-install-cut"),
          });
          blockDiscard = false;
          assert.strictEqual(undoInstRes.operation.status, "repair-required");

          const undoInstRepPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: undoInstRes.operation.opId,
            disposition: "restore",
          });
          assert.strictEqual(undoInstRepPrev.status, "ready");
          if (undoInstRepPrev.status !== "ready") return;
          const undoInstRepApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undoInstRepPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-restore-undo-inst"),
          });
          assert.strictEqual(undoInstRepApplied.operation.status, "applied");
          assert.strictEqual(NodeFS.lstatSync(freshLeafPath, { bigint: true }).ino, freshInode.ino);

          // 4. Complete an Update to v2, then cut Undo-Update right after quarantine-copy (before publishArchive) ->
          // intact restore brings v2 back with v2's exact inode!
          const updOkPrev = yield* placements.previewCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
            ref: v2Ref,
          });
          assert.strictEqual(updOkPrev.status, "ready");
          if (updOkPrev.status !== "ready") return;
          const updOkRes = yield* placements.applyCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: updOkPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-update-ok"),
          });
          assert.strictEqual(updOkRes.operation.status, "applied");
          const v2Inode = NodeFS.lstatSync(leafPath, { bigint: true });

          blockPublishArchive = true;
          const undoUpdPrev = yield* placements.previewCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            opId: updOkRes.operation.opId,
          });
          assert.strictEqual(undoUpdPrev.status, "ready");
          if (undoUpdPrev.status !== "ready") return;
          const undoUpdRes = yield* placements.applyCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undoUpdPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-undo-upd-cut"),
          });
          blockPublishArchive = false;
          assert.strictEqual(undoUpdRes.operation.status, "repair-required");

          const undoUpdRepPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: undoUpdRes.operation.opId,
            disposition: "restore",
          });
          assert.strictEqual(undoUpdRepPrev.status, "ready");
          if (undoUpdRepPrev.status !== "ready") return;
          const undoUpdRepApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undoUpdRepPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep1-restore-undo-upd"),
          });
          assert.strictEqual(undoUpdRepApplied.operation.status, "applied");
          assert.strictEqual(NodeFS.lstatSync(leafPath, { bigint: true }).ino, v2Inode.ino);
          assert.strictEqual(
            (yield* journal.findById(undoUpdRes.operation.opId, { includePaths: false }))?.status,
            "retired",
          );
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishCopy: (...args) =>
                  blockPublishCopy
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.publishCopy(...args),
                publishArchive: (...args) =>
                  blockPublishArchive
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.publishArchive(...args),
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "enforces R-86 exclude drift, foreign occupant preservation, final commit rollback + fresh restart settling repair-required, and racing repairs",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        const leaf = "restore-cuts";
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);
        const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");

        let blockDiscard = false;
        let failUpdateCasOnce = false;
        let origOpId!: SkillOperationId;
        let repairOpIdAfterRollback!: SkillOperationId;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v1Ref = yield* fx.importSkillPackage({
            packageId: "pkg-cuts-v1",
            componentId: "restore-cuts",
            skillMd: "---\nname: restore-cuts\ndescription: cuts\n---\n# cuts\n",
          });
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf,
            ref: v1Ref,
            requestId: "req-cuts-install",
          });

          // Cut remove right after quarantine.
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cuts-remove"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          origOpId = remRes.operation.opId;

          // Cut A: Foreign occupant appears between Preview and Apply -> refused before mutating foreign dir!
          const prevForeign = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origOpId,
            disposition: "restore",
          });
          assert.strictEqual(prevForeign.status, "ready");
          if (prevForeign.status !== "ready") return;
          NodeFS.mkdirSync(leafPath, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(leafPath, "foreign.txt"), "keep-me\n");
          const foreignErr = yield* Effect.flip(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: prevForeign.reviewId,
              requestId: SkillOperationRequestId.make("req-cuts-foreign"),
            }),
          );
          assert.strictEqual(foreignErr.reason, "changed");
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "foreign.txt"), "utf8"),
            "keep-me\n",
          );
          assert.isTrue(
            NodeFS.existsSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${origOpId}`)),
          );
          NodeFS.rmSync(leafPath, { recursive: true, force: true });

          // Cut B: Exclude drifts between Preview and Apply -> refused before worker.restore dispatch!
          const prevDrift = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origOpId,
            disposition: "restore",
          });
          assert.strictEqual(prevDrift.status, "ready");
          if (prevDrift.status !== "ready") return;
          const savedExclude = NodeFS.readFileSync(excludePath, "utf8");
          NodeFS.writeFileSync(excludePath, "# drifted exclude\n");
          const driftErr = yield* Effect.flip(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: prevDrift.reviewId,
              requestId: SkillOperationRequestId.make("req-cuts-drift"),
            }),
          );
          assert.strictEqual(driftErr.reason, "changed");
          assert.isFalse(NodeFS.existsSync(leafPath));
          NodeFS.writeFileSync(excludePath, savedExclude);

          // Cut C: Two reviews racing for the same parent claim -> one runs, one refuses busy or target-conflict.
          // Plus Cut D: inject CAS failure in final durable commit so worker.restore succeeded on disk
          // but SQL rolled back -> repair settles repair-required and parent stays repair-required!
          failUpdateCasOnce = true;
          const prevRace1 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origOpId,
            disposition: "restore",
          });
          const prevRace2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origOpId,
            disposition: "restore",
          });
          assert.strictEqual(prevRace1.status, "ready");
          assert.strictEqual(prevRace2.status, "ready");
          if (prevRace1.status !== "ready" || prevRace2.status !== "ready") return;

          const [r1, r2] = yield* Effect.all(
            [
              Effect.result(
                placements.applyCopyRepair({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: prevRace1.reviewId,
                  requestId: SkillOperationRequestId.make("req-cuts-race-1"),
                }),
              ),
              Effect.result(
                placements.applyCopyRepair({
                  session: SESSION,
                  environmentId: ENV_ID,
                  reviewId: prevRace2.reviewId,
                  requestId: SkillOperationRequestId.make("req-cuts-race-2"),
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const successes = [r1, r2].filter((r) => r._tag === "Success");
          const failures = [r1, r2].filter((r) => r._tag === "Failure");
          assert.strictEqual(successes.length, 1);
          assert.strictEqual(failures.length, 1);
          assert.include(["busy", "target-conflict", "changed"], failures[0]!.failure.reason);

          const rolledBackOp = successes[0]!.success.operation;
          assert.strictEqual(rolledBackOp.status, "repair-required");
          repairOpIdAfterRollback = rolledBackOp.opId;
          assert.isTrue(NodeFS.existsSync(leafPath));
          assert.strictEqual(
            (yield* journal.findById(origOpId, { includePaths: false }))?.status,
            "repair-required",
          );
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
              }),
              wrapStore: (real) => ({
                ...real,
                updateCopyPlacementCas: (draft, receipt) => {
                  if (failUpdateCasOnce) {
                    failUpdateCasOnce = false;
                    return real.updateCopyPlacementCas(
                      { ...draft, expectedRowVersion: draft.expectedRowVersion + 99 },
                      receipt,
                    );
                  }
                  return real.updateCopyPlacementCas(draft, receipt);
                },
              }),
            }),
          ),
        );

        // Fresh runtime restart: simulates a crash where repairOp was left pending after worker.restore moved the tree!
        // Reset repairOp back to pending in SQLite and boot a fresh runtime -> classifyOnStart MUST settle repair-required (never applied).
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          yield* sql`
            UPDATE skill_operations SET status = 'pending', finished_at = NULL, finish_details_json = NULL
            WHERE op_id = ${repairOpIdAfterRollback}
          `;
          const report = yield* startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready");
          assert.deepStrictEqual(report.outcomes, [
            { opId: repairOpIdAfterRollback, status: "repair-required" },
          ]);
          assert.strictEqual(
            (yield* journal.findById(origOpId, { includePaths: false }))?.status,
            "repair-required",
          );
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );
});

describe("skillOperationRepair — Repair 2 (Partial discard restore-saved & repair-manual-clear)", () => {
  it.live(
    "preserves real mid-discard partial quarantine (never calling restore/discard), publishes verified archive with fresh inode CAS, and refuses occupied leaf or corrupt archive",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        const executable = yield* HostProcess.ExecutablePath;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const leaf = "partial-discard-demo";
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);
        const workerMainUrl = NodeURL.pathToFileURL(
          fx.path.resolve(import.meta.dirname, "./skillMutationWorkerMain.ts"),
        ).href;
        const treeNativeUrl = NodeURL.pathToFileURL(
          fx.path.resolve(import.meta.dirname, "./skillTreeNative.ts"),
        ).href;

        const markerFlag = fx.path.join(fx.root, "crash-on-first-unlink.flag");
        let sawMidDiscardExit = false;
        let origRemoveOpId!: SkillOperationId;
        let installedPlacementId!: SkillPlacementId;
        let originalInstalledFingerprint!: string;
        let originalIno!: bigint;

        // Phase 1: install edited Copy, then run Remove with a real worker exit after the first unlink inside discard.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v1Ref = yield* fx.importSkillPackage({
            packageId: "pkg-partial-v1",
            componentId: "partial-discard-demo",
            skillMd: "---\nname: partial-discard-demo\ndescription: v1\n---\n# v1\n",
            supportFiles: [
              { path: "bin/tool.sh", bytes: "#!/bin/sh\necho tool\n", executable: true },
              { path: "notes/extra.txt", bytes: "extra-data\n" },
            ],
          });

          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf,
            ref: v1Ref,
            requestId: "req-rep2-install",
          });
          installedPlacementId = installed.placementId;
          const beforeRow = Option.getOrThrow(
            yield* store.findPlacementById(installed.placementId),
          );
          originalInstalledFingerprint = beforeRow.placement.installedFingerprint!;

          // Edit the installed Copy locally so we prove restore-saved restores the edited bytes AND preserves installedFingerprint!
          NodeFS.writeFileSync(
            fx.path.join(leafPath, "notes", "extra.txt"),
            "local-edited-bytes\n",
          );
          originalIno = NodeFS.lstatSync(leafPath, { bigint: true }).ino;

          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
            overwriteEdited: true,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;

          // Arm the child worker to exit immediately after unlinking the first file during discard.
          NodeFS.writeFileSync(markerFlag, "armed");
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-rep2-remove-partial"),
          });
          NodeFS.rmSync(markerFlag, { force: true });

          assert.isTrue(sawMidDiscardExit);
          assert.strictEqual(remRes.operation.status, "repair-required");
          origRemoveOpId = remRes.operation.opId;
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              workerConfig: {
                onEvent: (event) => {
                  if (event.type === "exit" && event.code === 42) {
                    sawMidDiscardExit = true;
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
            }),
          ),
        );

        // Verify partial quarantine actually exists on disk with original directory inode and missing file.
        const partialQuarantinePath = fx.path.join(
          fx.repo,
          `.t3-skill-quarantine-${origRemoveOpId}`,
        );
        assert.isTrue(NodeFS.existsSync(partialQuarantinePath));
        assert.strictEqual(
          NodeFS.lstatSync(partialQuarantinePath, { bigint: true }).ino,
          originalIno,
        );
        assert.isFalse(NodeFS.existsSync(leafPath));

        // Phase 2: Repair with clean worker observing every call (assert ZERO restore/discard calls!).
        let restoreOrDiscardCalls = 0;
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          // (a) restore and acknowledge MUST refuse repair-manual-clear while partial slot remains.
          const restoreRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origRemoveOpId,
            disposition: "restore",
          });
          assert.strictEqual(restoreRefused.status, "refused");
          if (restoreRefused.status === "refused") {
            assert.strictEqual(restoreRefused.reason, "repair-manual-clear");
            assert.deepStrictEqual(restoreRefused.offeredDispositions, ["restore-saved"]);
          }
          const ackRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origRemoveOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackRefused.status, "refused");
          if (ackRefused.status === "refused") {
            assert.strictEqual(ackRefused.reason, "repair-manual-clear");
          }

          // (b) Occupied leaf beside partial quarantine -> preserved untouched, restore-saved refused target-occupied!
          NodeFS.mkdirSync(leafPath, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(leafPath, "user.txt"), "keep-occupied\n");
          const occupiedRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origRemoveOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(occupiedRefused.status, "refused");
          if (occupiedRefused.status === "refused") {
            assert.strictEqual(occupiedRefused.reason, "target-occupied");
          }
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "user.txt"), "utf8"),
            "keep-occupied\n",
          );
          NodeFS.rmSync(leafPath, { recursive: true, force: true });

          // (c) Corrupt saved archive -> restore-saved refused undo-unavailable!
          const archivePath = fx.path.join(fx.undoRoot, origRemoveOpId, "0.bin");
          const savedArchiveBytes = NodeFS.readFileSync(archivePath);
          const corrupted = Buffer.from(savedArchiveBytes);
          corrupted[corrupted.byteLength - 1] = corrupted[corrupted.byteLength - 1]! ^ 0xff;
          NodeFS.writeFileSync(archivePath, corrupted, { mode: 0o600 });
          const corruptRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origRemoveOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(corruptRefused.status, "refused");
          if (corruptRefused.status === "refused") {
            assert.strictEqual(corruptRefused.reason, "undo-unavailable");
          }
          NodeFS.writeFileSync(archivePath, savedArchiveBytes, { mode: 0o600 });

          // (d) Verified archive + absent leaf + partial quarantine -> restore-saved succeeds,
          // emits manualClearNotice, preserves partial slot untouched, masks modes (& 0o777),
          // restores edited bytes with fresh inode CAS, and preserves installedFingerprint!
          const prevSaved = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: origRemoveOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevSaved.status, "ready");
          if (prevSaved.status !== "ready") return;
          assert.strictEqual(prevSaved.disposition, "restore-saved");
          assert.strictEqual(prevSaved.finishDisposition, "restored");
          assert.strictEqual(prevSaved.manualClearNotice?.reason, "repair-manual-clear");
          assert.deepStrictEqual(prevSaved.steps, ["publish-saved-archive"]);

          const applied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: prevSaved.reviewId,
            requestId: SkillOperationRequestId.make("req-rep2-restore-saved"),
          });
          assert.strictEqual(applied.operation.status, "applied");
          assert.strictEqual(restoreOrDiscardCalls, 0);

          // Partial slot was preserved untouched on disk!
          assert.isTrue(NodeFS.existsSync(partialQuarantinePath));
          // Restored tree has exact edited bytes, executable mode, and a FRESH inode!
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "notes", "extra.txt"), "utf8"),
            "local-edited-bytes\n",
          );
          const restoredStat = NodeFS.lstatSync(leafPath, { bigint: true });
          assert.notStrictEqual(restoredStat.ino, originalIno);
          const toolMode = NodeFS.lstatSync(fx.path.join(leafPath, "bin", "tool.sh")).mode & 0o7777;
          assert.strictEqual(toolMode & 0o7000, 0);
          assert.notStrictEqual(toolMode & 0o111, 0);

          // Placement CAS updated to fresh inode while preserving original installedFingerprint!
          const placementAfter = Option.getOrThrow(
            yield* store.findPlacementById(installedPlacementId),
          );
          assert.strictEqual(placementAfter.placement.rowVersion, 2);
          assert.strictEqual(
            placementAfter.placement.installedFingerprint,
            originalInstalledFingerprint,
          );
          assert.strictEqual(placementAfter.realizations[0]?.entryIdentity?.ino, restoredStat.ino);
          assert.strictEqual(
            (yield* journal.findById(origRemoveOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, origRemoveOpId)));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                restore: (...args) => {
                  restoreOrDiscardCalls += 1;
                  return real.restore(...args);
                },
                dispatch: (job) => {
                  if (job.op === "discard" || job.op === "restore") {
                    restoreOrDiscardCalls += 1;
                  }
                  return real.dispatch(job);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restores undo-remove-copy from an expired (>30d / >100 rows) pinned source archive via repair authority after clearing leftover stage, and handles stage crash + rollback cuts",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        const leaf = "expired-undo-rem";
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);

        let failPublishArchiveOnce = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v1Ref = yield* fx.importSkillPackage({
            packageId: "pkg-exp-undo-rem",
            componentId: "expired-undo-rem",
            skillMd: "---\nname: expired-undo-rem\ndescription: exp\n---\n# exp\n",
            supportFiles: [{ path: "data.txt", bytes: "archived-payload\n" }],
          });
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf,
            ref: v1Ref,
            requestId: "req-exp-install",
          });

          // Complete a normal Remove so we have an applied remove-copy with a saved archive.
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: installed.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remApplied = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-exp-remove"),
          });
          assert.strictEqual(remApplied.operation.status, "applied");
          const sourceRemoveOpId = remApplied.operation.opId;

          // Start Undo Remove and inject a worker failure leaving a leftover stage slot -> settles repair-required!
          failPublishArchiveOnce = true;
          const undoRemPrev = yield* placements.previewCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            opId: sourceRemoveOpId,
          });
          assert.strictEqual(undoRemPrev.status, "ready");
          if (undoRemPrev.status !== "ready") return;
          const undoRemRes = yield* placements.applyCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undoRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-exp-undo-rem"),
          });
          assert.strictEqual(undoRemRes.operation.status, "repair-required");
          const undoRemOpId = undoRemRes.operation.opId;

          // Create an explicit leftover stage directory attributed to undoRemOpId.
          const leftoverStage = fx.path.join(fx.repo, `.t3-skill-stage-${undoRemOpId}`);
          NodeFS.mkdirSync(leftoverStage, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(leftoverStage, "partial.tmp"), "junk");

          // Age sourceRemoveOpId past 30 days and insert 105 filler terminal rows so ordinary Undo retention expires!
          const nowMs = yield* Clock.currentTimeMillis;
          const oldMs = nowMs - 31 * 24 * 60 * 60 * 1000;
          yield* sql`
            UPDATE skill_operations SET created_at = ${oldMs}, finished_at = ${oldMs}
            WHERE op_id = ${sourceRemoveOpId}
          `;
          yield* sql`
            WITH RECURSIVE filler(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM filler WHERE i < 105)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('f2%030x', i), 'fixture', 'exp-fill:' || i, 'exp-fill:' || i,
              'update', 1, 'conflict', ${"a".repeat(64)}, '{}', 0, ${nowMs - 2000}, ${nowMs - 1000}
            FROM filler
          `;

          // While leftoverStage exists, repair MUST refuse repair-manual-clear.
          const stageBlocked = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: undoRemOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(stageBlocked.status, "refused");
          if (stageBlocked.status === "refused") {
            assert.strictEqual(stageBlocked.reason, "repair-manual-clear");
          }

          // User manually moves leftoverStage aside -> now BOTH restore-saved AND acknowledge are offered!
          NodeFS.rmSync(leftoverStage, { recursive: true, force: true });

          // Foreign occupant race between Preview and Apply MUST refuse "changed" and preserve the occupant!
          const racePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: undoRemOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(racePrev.status, "ready");
          if (racePrev.status !== "ready") return;
          NodeFS.mkdirSync(leafPath, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(leafPath, "foreign.txt"), "do-not-clobber\n");
          const raceRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: racePrev.reviewId,
              requestId: SkillOperationRequestId.make("req-exp-race-occupant"),
            }),
          );
          assert.isTrue(Result.isFailure(raceRes));
          if (Result.isFailure(raceRes)) {
            assert.strictEqual(raceRes.failure.reason, "changed");
          }
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "foreign.txt"), "utf8"),
            "do-not-clobber\n",
          );
          NodeFS.rmSync(leafPath, { recursive: true, force: true });

          const prevSaved = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: undoRemOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevSaved.status, "ready");
          if (prevSaved.status !== "ready") return;
          assert.deepStrictEqual(prevSaved.offeredDispositions, ["restore-saved", "acknowledge"]);
          assert.isUndefined(prevSaved.manualClearNotice);

          const repApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: prevSaved.reviewId,
            requestId: SkillOperationRequestId.make("req-exp-restore-saved"),
          });
          assert.strictEqual(repApplied.operation.status, "applied");
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "data.txt"), "utf8"),
            "archived-payload\n",
          );
          // Re-inserted placement row carries original placementId with bumped rowVersion!
          const restoredRow = Option.getOrThrow(
            yield* store.findPlacementById(installed.placementId),
          );
          assert.strictEqual(restoredRow.placement.rowVersion, 2);
          assert.strictEqual(restoredRow.placement.lastOperationId, repApplied.operation.opId);
          // Expired sourceRemoveOpId was unpinned and evicted, and its archive directory removed after commit!
          assert.isUndefined(yield* journal.findById(sourceRemoveOpId, { includePaths: false }));
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, sourceRemoveOpId)));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishArchive: (proof, expected, opId, archive) => {
                  if (failPublishArchiveOnce) {
                    failPublishArchiveOnce = false;
                    // Leave a stage dir behind and simulate worker-lost.
                    NodeFS.mkdirSync(fx.path.join(fx.repo, `.t3-skill-stage-${opId}`), {
                      recursive: true,
                    });
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.publishArchive(proof, expected, opId, archive);
                },
              }),
            }),
          ),
        );

        // Final commit rollback + fresh restart classifyOnStart cut for restore-saved.
        let failInsertOnce = false;
        let rollbackParentOpId!: SkillOperationId;
        let rollbackRepairOpId!: SkillOperationId;
        const leaf2 = "expired-undo-rem-cut";
        const leaf2Path = fx.path.join(fx.repo, ".agents", "skills", leaf2);
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v2Ref = yield* fx.importSkillPackage({
            packageId: "pkg-exp-undo-rem-2",
            componentId: "expired-undo-rem-cut",
            skillMd: "---\nname: expired-undo-rem-cut\ndescription: cut\n---\n# cut\n",
          });
          const inst2 = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leaf2,
            ref: v2Ref,
            requestId: "req-cut-install",
          });
          const rem2Prev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst2.placementId,
          });
          assert.strictEqual(rem2Prev.status, "ready");
          if (rem2Prev.status !== "ready") return;
          const rem2Applied = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rem2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-remove"),
          });
          assert.strictEqual(rem2Applied.operation.status, "applied");

          failPublishArchiveOnce = true;
          const undo2Prev = yield* placements.previewCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            opId: rem2Applied.operation.opId,
          });
          assert.strictEqual(undo2Prev.status, "ready");
          if (undo2Prev.status !== "ready") return;
          const undo2Res = yield* placements.applyCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: undo2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-undo-rem"),
          });
          assert.strictEqual(undo2Res.operation.status, "repair-required");
          rollbackParentOpId = undo2Res.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-stage-${rollbackParentOpId}`), {
            recursive: true,
            force: true,
          });

          const rep2Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: rollbackParentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(rep2Prev.status, "ready");
          if (rep2Prev.status !== "ready") return;
          failInsertOnce = true;
          const rep2Res = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rep2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-restore-saved"),
          });
          assert.strictEqual(rep2Res.operation.status, "repair-required");
          rollbackRepairOpId = rep2Res.operation.opId;
          assert.isTrue(NodeFS.existsSync(leaf2Path));
          assert.strictEqual(
            (yield* journal.findById(rollbackParentOpId, { includePaths: false }))?.status,
            "repair-required",
          );
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishArchive: (proof, expected, opId, archive) => {
                  if (failPublishArchiveOnce) {
                    failPublishArchiveOnce = false;
                    NodeFS.mkdirSync(fx.path.join(fx.repo, `.t3-skill-stage-${opId}`), {
                      recursive: true,
                    });
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.publishArchive(proof, expected, opId, archive);
                },
              }),
              wrapStore: (real) => ({
                ...real,
                insertCopyPlacement: (draft, receipt) => {
                  if (failInsertOnce) {
                    failInsertOnce = false;
                    return Effect.fail(new SkillPlacementStoreError({ reason: "target-conflict" }));
                  }
                  return real.insertCopyPlacement(draft, receipt);
                },
              }),
            }),
          ),
        );

        // Restart recovery after crash on pending restore-saved repair op settles repair-required (never applied).
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          yield* sql`
            UPDATE skill_operations SET status = 'pending', finished_at = NULL, finish_details_json = NULL
            WHERE op_id = ${rollbackRepairOpId}
          `;
          const report = yield* startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready");
          assert.deepStrictEqual(report.outcomes, [
            { opId: rollbackRepairOpId, status: "repair-required" },
          ]);
          assert.strictEqual(
            (yield* journal.findById(rollbackParentOpId, { includePaths: false }))?.status,
            "repair-required",
          );
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );
});
