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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as Sessions from "../auth/SessionStore.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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
import { observeBoundarySlots } from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import * as Startup from "./SkillOperationStartup.ts";
import {
  type SkillPlacementId,
  SkillPlacementStore,
  SkillPlacementStoreError,
} from "./SkillPlacementStore.ts";
import * as PlacementOperations from "./SkillPlacementOperations.ts";
import { refusedRepairSlots } from "./skillPlacementPreview.ts";
import { COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE } from "./skillOperationRepairDecisions.ts";
import * as Setup from "./skillSetup.ts";
import { SkillPlacements } from "./SkillPlacements.ts";
import { pickSkillTreeIdentity, type SkillTreeIdentity } from "./skillIdentity.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import { makeCombinedCopyStartupObserver } from "./skillOperationRepair.ts";
import { openSkillTreeNative, SkillTreeNativeError } from "./skillTreeNative.ts";
import type { SkillTreeSummary } from "./skillTreeObservation.ts";

const ENV_ID = EnvironmentId.make("env-c4-repair-test");
const PROJECT_1 = ProjectId.make("project-c4-repair-1");
const AT = "2026-12-01T12:00:00.000Z";
const SESSION: Target.SkillMutationSession = {
  sessionId: AuthSessionId.make("session-c4-repair"),
  scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
  authority: "ordinary",
};

const directoryIdentity = Effect.fn("skillOperationRepair.test.directoryIdentity")(function* (
  path: string,
) {
  using lib = openSkillTreeNative(yield* HostProcess.Platform, yield* HostProcess.Architecture);
  const fd = lib.native.openRoot(path);
  try {
    const identity = pickSkillTreeIdentity(lib.native.stat(fd));
    const { birthtimeNs } = NodeFS.lstatSync(path, { bigint: true });
    if (birthtimeNs !== 0n) assert.strictEqual(identity.birthtimeNs, birthtimeNs);
    return identity;
  } finally {
    lib.native.close(fd);
  }
});

// Without kernel birth time, ext4 can give a new directory the deleted directory's identity.
function reusedInodeWithUnknownBirthTime(recorded: SkillTreeIdentity, observed: SkillTreeIdentity) {
  return (
    (recorded.birthtimeNs === undefined || observed.birthtimeNs === undefined) &&
    recorded.dev === observed.dev &&
    recorded.ino === observed.ino
  );
}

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

    let pkgCounter = 0;

    const buildRuntimeLayer = (layerOptions?: {
      readonly wrapWorker?: (
        real: Worker.SkillMutationWorker["Service"],
      ) => Worker.SkillMutationWorker["Service"];
      readonly wrapJournal?: (
        real: Journal.SkillOperationJournal["Service"],
      ) => Journal.SkillOperationJournal["Service"];
      readonly wrapStore?: (real: SkillPlacementStore["Service"]) => SkillPlacementStore["Service"];
      readonly wrapExcludes?: (
        real: Excludes.GitSkillExcludes["Service"],
      ) => Excludes.GitSkillExcludes["Service"];
      readonly workerConfig?: {
        readonly launch?: () => Worker.SkillMutationWorkerLaunchSpec;
        readonly onEvent?: (event: Worker.SkillMutationWorkerEvent) => void;
      };
      readonly loadNative?: typeof openSkillTreeNative;
      readonly architecture?: NodeJS.Architecture;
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

      const journalLayer = layerOptions?.wrapJournal
        ? Layer.effect(
            Journal.SkillOperationJournal,
            Effect.map(Journal.SkillOperationJournal, layerOptions.wrapJournal),
          ).pipe(Layer.provide(Journal.layer))
        : Journal.layer;

      const lowerCore = Layer.mergeAll(
        journalLayer,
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
        ...(layerOptions?.loadNative
          ? [Layer.succeed(Journal.LoadSkillTreeNative, layerOptions.loadNative)]
          : []),
        ...(layerOptions?.architecture
          ? [Layer.succeed(HostProcess.Architecture, layerOptions.architecture)]
          : []),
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

    const createWorktree = (name: string, threadId: ThreadId, projectId: ProjectId = PROJECT_1) => {
      const wtPath = path.join(root, `wt-${name}`);
      runGit(repo, "worktree", "add", "-q", "-b", `wt-${name}`, wtPath);
      NodeFS.mkdirSync(path.join(wtPath, ".agents", "skills"), { recursive: true });
      rows.threads.set(threadId, {
        id: threadId,
        projectId,
        worktreePath: wtPath,
        deletedAt: null,
      } as OrchestrationV2AppThread);
      return { worktreePath: wtPath, threadId };
    };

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
      createWorktree,
    };
  },
);

const runLayer = Layer.merge(NodeServices.layer, NodeCrypto.layer);

it.live.each([
  "reconcile-before-placement",
  "reconcile-published-placement",
  "repair-restore",
] as const)("retains the recorded birth time in %s when Repair observes none", (mode) =>
  Effect.gen(function* () {
    if (!isSupportedWorkerHost(yield* HostProcess.Platform, yield* HostProcess.Architecture))
      return;
    const fx = yield* createRepairFixture();
    const leaf = "birth-time-repair";
    const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);
    const published: SkillTreeIdentity[] = [];
    let repairing = false;
    const withoutBirthTime = (tree: SkillTreeSummary): SkillTreeSummary => ({
      ...tree,
      identity: { dev: tree.identity.dev, ino: tree.identity.ino },
    });
    const runtime = fx.buildRuntimeLayer({
      wrapWorker: (real) => ({
        ...real,
        publishCopy: (...args) =>
          real.publishCopy(...args).pipe(
            Effect.map((image) => {
              const identity = {
                ...image.identity,
                birthtimeNs: image.identity.birthtimeNs ?? BigInt(published.length + 1),
              };
              published.push(identity);
              return { ...image, identity };
            }),
          ),
        dispatch: (job) =>
          job.op === "discard"
            ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
            : real.dispatch(job),
        observe: (...args) =>
          real
            .observe(...args)
            .pipe(
              Effect.map((observed) =>
                repairing && observed.kind === "tree-summary"
                  ? withoutBirthTime(observed)
                  : observed,
              ),
            ),
        restore: (...args) => real.restore(...args).pipe(Effect.map(withoutBirthTime)),
      }),
    });
    yield* Effect.gen(function* () {
      const startup = yield* Startup.SkillOperationStartup;
      assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
      const placements = yield* SkillPlacements;
      const store = yield* SkillPlacementStore;
      const ref = (version: string) =>
        fx.importSkillPackage({
          packageId: `pkg-repair-birth-${version}`,
          componentId: leaf,
          skillMd: `---\nname: ${leaf}\ndescription: ${version}\n---\n${version}\n`,
        });
      const installed = yield* fx.installSkillCopy({
        leaf,
        destination: { kind: "registered", projectId: PROJECT_1 },
        ref: yield* ref("v1"),
        requestId: "req-birth-install",
      });
      const update = yield* placements.previewCopyUpdate({
        session: SESSION,
        environmentId: ENV_ID,
        placementId: installed.placementId,
        ref: yield* ref("v2"),
      });
      assert.strictEqual(update.status, "ready");
      if (update.status !== "ready") return;
      const interrupted = yield* placements.applyCopyUpdate({
        session: SESSION,
        environmentId: ENV_ID,
        reviewId: update.reviewId,
        requestId: SkillOperationRequestId.make("req-birth-update"),
      });
      assert.strictEqual(interrupted.operation.status, "repair-required");
      assert.lengthOf(published, 2);
      const quarantine = fx.path.join(
        fx.repo,
        `.t3-skill-quarantine-${interrupted.operation.opId}`,
      );
      if (mode === "reconcile-published-placement") {
        NodeFS.renameSync(quarantine, fx.path.join(fx.root, "old-tree"));
      } else {
        NodeFS.renameSync(leafPath, fx.path.join(fx.root, "published-tree"));
        if (mode === "reconcile-before-placement") NodeFS.renameSync(quarantine, leafPath);
      }
      repairing = true;
      const repair = yield* placements.previewCopyRepair({
        session: SESSION,
        environmentId: ENV_ID,
        opId: interrupted.operation.opId,
        disposition: mode === "repair-restore" ? "restore" : "acknowledge",
      });
      assert.strictEqual(repair.status, "ready");
      if (repair.status !== "ready") return;
      const applied = yield* placements.applyCopyRepair({
        session: SESSION,
        environmentId: ENV_ID,
        reviewId: repair.reviewId,
        requestId: SkillOperationRequestId.make("req-birth-repair"),
      });
      assert.strictEqual(applied.operation.status, "applied");
      const record = Option.getOrThrow(yield* store.findPlacementById(installed.placementId));
      assert.deepStrictEqual(
        record.realizations[0]?.entryIdentity,
        mode === "reconcile-published-placement" ? published[1] : published[0],
      );
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.provide(runLayer)),
);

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
          const restored = repPrev.wirePreview.targets[0]!;
          assert.strictEqual(restored.path, leafPath);
          assert.strictEqual(restored.before.entryKind, "absent");
          assert.strictEqual(restored.after.entryKind, "directory");
          assert.strictEqual(restored.after.treeFingerprint, remPrev.beforeTree.rawFingerprint);
          assert.strictEqual(restored.gitEffect, "stageable-copy");
          assert.deepStrictEqual(restored.inverse, {
            available: false,
            reason: "undo-unavailable",
          });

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
        let expectedArchiveFingerprint!: string;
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
          expectedArchiveFingerprint = remPrev.beforeTree.descriptorDigest;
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
          assert.deepStrictEqual(
            prevSaved.wirePreview.manualClearNotice,
            prevSaved.manualClearNotice,
          );
          assert.strictEqual(
            prevSaved.wirePreview.targets[0]!.after.treeFingerprint,
            expectedArchiveFingerprint,
          );
          const wireJson = JSON.stringify(prevSaved.wirePreview);
          assert.notInclude(wireJson, archivePath);
          assert.notInclude(wireJson, "archiveSha256");
          assert.notInclude(wireJson, "preconditionDigest");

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

describe("skillOperationRepair — Repair 3 (Acknowledge: present, verified-gone, prior repair child, quota)", () => {
  it.live(
    "acknowledges present checkouts across absent, foreign/unmarked, edited-owned, and published-marked leaves, refusing remaining slots or drift",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();

        let blockDiscard = false;
        let failPublishCopyOnce = false;
        const lateOccupants = [
          { kind: "file", identity: { dev: 1n, ino: 2n } },
          { kind: "link", identity: { dev: 1n, ino: 3n }, target: "elsewhere" },
          { kind: "directory", identity: { dev: 1n, ino: 4n } },
        ] as const;
        let nextOccupant: (typeof lateOccupants)[number] | undefined;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const v1Ref = yield* fx.importSkillPackage({
            packageId: "pkg-ack-v1",
            componentId: "ack-skill",
            skillMd: "---\nname: ack-skill\ndescription: v1\n---\n# v1\n",
            supportFiles: [{ path: "note.txt", bytes: "v1-content\n" }],
          });
          const v2Ref = yield* fx.importSkillPackage({
            packageId: "pkg-ack-v2",
            componentId: "ack-skill",
            skillMd: "---\nname: ack-skill\ndescription: v2\n---\n# v2\n",
            supportFiles: [{ path: "note.txt", bytes: "v2-content\n" }],
          });

          // (a) Absent leaf after clearing quarantine -> deletes stale beforePlacement, retires parent, drops archive.
          const leafAbsent = "ack-absent";
          const instAbsent = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leafAbsent,
            ref: v1Ref,
            requestId: "req-ack-inst-absent",
          });
          blockDiscard = true;
          const remAbsentPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instAbsent.placementId,
          });
          assert.strictEqual(remAbsentPrev.status, "ready");
          if (remAbsentPrev.status !== "ready") return;
          const remAbsentRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remAbsentPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-rem-absent"),
          });
          blockDiscard = false;
          assert.strictEqual(remAbsentRes.operation.status, "repair-required");
          const absentOpId = remAbsentRes.operation.opId;

          // While quarantine remains -> acknowledge refuses repair-manual-clear.
          const blockedAck = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: absentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(blockedAck.status, "refused");
          if (blockedAck.status === "refused") {
            assert.strictEqual(blockedAck.reason, "repair-manual-clear");
          }

          // Clear quarantine slot manually -> acknowledge offered alongside restore-saved.
          const qAbsent = fx.path.join(fx.repo, `.t3-skill-quarantine-${absentOpId}`);
          NodeFS.rmSync(qAbsent, { recursive: true, force: true });

          for (const occupant of lateOccupants) {
            nextOccupant = occupant;
            const preview = yield* placements.previewCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              opId: absentOpId,
              disposition: "acknowledge",
            });
            assert.isUndefined(nextOccupant);
            assert.strictEqual(preview.status, "ready");
            if (preview.status !== "ready") throw new Error("Expected occupant acknowledgement");
            assert.strictEqual(preview.disclosures.reconciledLeafState, "unadopted-occupant");
            const { before, after } = preview.wirePreview.targets[0]!;
            assert.strictEqual(before.entryKind, occupant.kind);
            assert.deepStrictEqual(after, before);
          }

          // Drift check: preview clean, then reintroduce a stage slot before Apply -> refused "changed"!
          const driftPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: absentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(driftPrev.status, "ready");
          if (driftPrev.status !== "ready") return;
          const reintroducedSlot = fx.path.join(fx.repo, `.t3-skill-stage-${absentOpId}`);
          NodeFS.mkdirSync(reintroducedSlot, { recursive: true });
          const driftRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: driftPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-ack-drift"),
            }),
          );
          assert.isTrue(Result.isFailure(driftRes));
          if (Result.isFailure(driftRes)) {
            assert.strictEqual(driftRes.failure.reason, "changed");
          }
          NodeFS.rmSync(reintroducedSlot, { recursive: true, force: true });

          const ackAbsentPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: absentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackAbsentPrev.status, "ready");
          if (ackAbsentPrev.status !== "ready") return;
          assert.strictEqual(ackAbsentPrev.disposition, "acknowledge");
          assert.strictEqual(ackAbsentPrev.finishDisposition, "resolved");
          assert.deepStrictEqual(ackAbsentPrev.steps, ["record-repair-ack"]);
          assert.deepStrictEqual(ackAbsentPrev.gitEffect, {
            kind: "none",
            reason: "not-applicable",
          });
          assert.isTrue(ackAbsentPrev.disclosures.releasesOwnership);
          assert.isTrue(ackAbsentPrev.disclosures.dropsSavedUndo);
          assert.strictEqual(ackAbsentPrev.disclosures.reconciledLeafState, "absent");

          const ackAbsentRes = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackAbsentPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-apply-absent"),
          });
          assert.strictEqual(ackAbsentRes.operation.status, "applied");
          assert.strictEqual(ackAbsentRes.operation.finishDetails?.reason, "resolved");
          assert.isTrue(Option.isNone(yield* store.findPlacementById(instAbsent.placementId)));
          assert.strictEqual(
            (yield* journal.findById(absentOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, absentOpId)));

          // (b) Foreign/unmarked leaf (row identity no longer at leaf) -> preserved unadopted, stale row deleted.
          const leafForeign = "ack-foreign";
          const leafForeignPath = fx.path.join(fx.repo, ".agents", "skills", leafForeign);
          const instForeign = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leafForeign,
            ref: v1Ref,
            requestId: "req-ack-inst-foreign",
          });
          blockDiscard = true;
          const remForeignPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instForeign.placementId,
          });
          assert.strictEqual(remForeignPrev.status, "ready");
          if (remForeignPrev.status !== "ready") return;
          const remForeignRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remForeignPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-rem-foreign"),
          });
          blockDiscard = false;
          const foreignOpId = remForeignRes.operation.opId;
          const foreignQuarantinePath = fx.path.join(
            fx.repo,
            `.t3-skill-quarantine-${foreignOpId}`,
          );
          NodeFS.renameSync(foreignQuarantinePath, leafForeignPath);
          const oldTree = yield* directoryIdentity(leafForeignPath);
          assert.deepStrictEqual(
            Option.getOrThrow(yield* store.findPlacementById(instForeign.placementId))
              .realizations[0]?.entryIdentity,
            oldTree,
          );
          NodeFS.rmSync(leafForeignPath, { recursive: true });
          NodeFS.mkdirSync(leafForeignPath);
          NodeFS.writeFileSync(fx.path.join(leafForeignPath, "user.txt"), "unadopted-foreign\n");
          const legacyReuse = reusedInodeWithUnknownBirthTime(
            oldTree,
            yield* directoryIdentity(leafForeignPath),
          );

          const ackForeignPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: foreignOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackForeignPrev.status, "ready");
          if (ackForeignPrev.status !== "ready") return;
          const kept = ackForeignPrev.wirePreview.targets[0]!;
          assert.strictEqual(kept.path, leafForeignPath);
          assert.strictEqual(kept.gitEffect, "none");
          assert.deepStrictEqual(kept.before, kept.after);
          assert.isNotNull(kept.before.treeFingerprint);
          assert.strictEqual(ackForeignPrev.disclosures.unadoptedLeafPreserved, !legacyReuse);
          assert.strictEqual(ackForeignPrev.disclosures.releasesOwnership, !legacyReuse);
          assert.strictEqual(
            ackForeignPrev.disclosures.reconciledLeafState,
            legacyReuse ? "edited-before-tree" : "unadopted-occupant",
          );

          const ackForeignRes = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackForeignPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-apply-foreign"),
          });
          assert.strictEqual(ackForeignRes.operation.status, "applied");
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafForeignPath, "user.txt"), "utf8"),
            "unadopted-foreign\n",
          );
          assert.strictEqual(
            Option.isNone(yield* store.findPlacementById(instForeign.placementId)),
            !legacyReuse,
          );

          // (b2) install-copy (no beforePlacement) with foreign occupant -> placementEffect "none", occupant preserved.
          const leafInstForeign = "ack-inst-foreign";
          const leafInstForeignPath = fx.path.join(fx.repo, ".agents", "skills", leafInstForeign);
          failPublishCopyOnce = true;
          const instFailPrev = yield* placements.previewCopyInstall({
            session: SESSION,
            environmentId: ENV_ID,
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leafInstForeign,
            ref: v1Ref,
          });
          assert.strictEqual(instFailPrev.status, "ready");
          if (instFailPrev.status !== "ready") return;
          const instFailRes = yield* placements.applyCopyInstall({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: instFailPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-inst-fail"),
          });
          assert.strictEqual(instFailRes.operation.status, "repair-required");
          const instFailOpId = instFailRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-stage-${instFailOpId}`), {
            recursive: true,
            force: true,
          });
          NodeFS.mkdirSync(leafInstForeignPath, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(leafInstForeignPath, "custom.txt"), "keep-me\n");
          const ackInstPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: instFailOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackInstPrev.status, "ready");
          if (ackInstPrev.status !== "ready") return;
          assert.isFalse(ackInstPrev.disclosures.releasesOwnership);
          assert.isTrue(ackInstPrev.disclosures.unadoptedLeafPreserved);
          const ackInstRes = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackInstPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-apply-inst-foreign"),
          });
          assert.strictEqual(ackInstRes.operation.status, "applied");
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafInstForeignPath, "custom.txt"), "utf8"),
            "keep-me\n",
          );

          // (c) Post-capture edited owned leaf (same inode, newer bytes than saved archive) ->
          // keeps newer bytes untouched, reconciles placement preserving installedFingerprint.
          const leafEdited = "ack-edited-owned";
          const leafEditedPath = fx.path.join(fx.repo, ".agents", "skills", leafEdited);
          const instEdited = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leafEdited,
            ref: v1Ref,
            requestId: "req-ack-inst-edited",
          });
          const sql = yield* SqlClient.SqlClient;
          const editedIdentity = yield* directoryIdentity(leafEditedPath);
          const legacyEntry = `dev:${editedIdentity.dev}:ino:${editedIdentity.ino}`;
          yield* sql`UPDATE skill_realizations SET entry_identity = ${legacyEntry} WHERE placement_id = ${instEdited.placementId}`;
          const oldReceiptRows = yield* sql<{ receipt_json: string }>`
            UPDATE skill_operation_steps SET receipt_json = json_remove(receipt_json, '$.identity.birthtimeNs')
            WHERE op_id = ${instEdited.opId} AND json_extract(receipt_json, '$.kind') = 'tree' RETURNING receipt_json
          `;
          assert.lengthOf(oldReceiptRows, 1);
          const storedRealization = sql<{ entry_identity: string; checkout_locator_json: string }>`
            SELECT entry_identity, checkout_locator_json FROM skill_realizations WHERE placement_id = ${instEdited.placementId}
          `;
          const legacyRows = yield* storedRealization;
          assert.strictEqual(legacyRows[0]?.entry_identity, legacyEntry);
          yield* Effect.gen(function* () {
            const restarted = yield* Startup.SkillOperationStartup;
            assert.strictEqual((yield* restarted.classifyOnStart()).readiness, "ready");
            const reopenedPlacements = yield* SkillPlacements;
            const legacyUndo = yield* reopenedPlacements.previewCopyUndo({
              session: SESSION,
              environmentId: ENV_ID,
              opId: instEdited.opId,
            });
            assert.strictEqual(legacyUndo.status, "ready");
          }).pipe(Effect.provide(Layer.fresh(fx.buildRuntimeLayer())));
          const beforeEditedRow = Option.getOrThrow(
            yield* store.findPlacementById(instEdited.placementId),
          );
          assert.deepStrictEqual(beforeEditedRow.realizations[0]?.entryIdentity, {
            dev: editedIdentity.dev,
            ino: editedIdentity.ino,
          });
          const staleDelete = yield* store.validateCopyPlacementDeleteDraft({
            placementId: instEdited.placementId,
            expectedRowVersion: beforeEditedRow.placement.rowVersion + 1,
            realizationCheckoutKey: beforeEditedRow.realizations[0]!.checkoutKey,
            expectedOwnedRootId: beforeEditedRow.realizations[0]!.ownedRootId,
            expectedEntryIdentity: editedIdentity,
          });
          assert.strictEqual(
            (yield* Effect.flip(store.deleteCopyPlacementCas(staleDelete))).reason,
            "version-conflict",
          );
          assert.deepStrictEqual(yield* storedRealization, legacyRows);
          const origInstalledFp = beforeEditedRow.placement.installedFingerprint!;
          const origTreeFp = beforeEditedRow.realizations[0]!.treeFingerprint!;
          blockDiscard = true;
          const remEditedPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instEdited.placementId,
          });
          assert.strictEqual(remEditedPrev.status, "ready");
          if (remEditedPrev.status !== "ready") return;
          const remEditedRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remEditedPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-rem-edited"),
          });
          blockDiscard = false;
          const editedOpId = remEditedRes.operation.opId;
          // Move quarantine back manually preserving inode, then edit bytes!
          NodeFS.renameSync(
            fx.path.join(fx.repo, `.t3-skill-quarantine-${editedOpId}`),
            leafEditedPath,
          );
          NodeFS.writeFileSync(
            fx.path.join(leafEditedPath, "note.txt"),
            "newer-post-capture-edit\n",
          );

          const ackEditedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: editedOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackEditedPrev.status, "ready");
          if (ackEditedPrev.status !== "ready") return;
          assert.isTrue(ackEditedPrev.disclosures.preservesNewerOwnedEdits);
          assert.isFalse(ackEditedPrev.disclosures.releasesOwnership);
          assert.strictEqual(ackEditedPrev.disclosures.reconciledLeafState, "edited-before-tree");

          assert.deepStrictEqual(yield* storedRealization, legacyRows);

          const ackEditedRes = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackEditedPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-apply-edited"),
          });
          assert.strictEqual(ackEditedRes.operation.status, "applied");
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafEditedPath, "note.txt"), "utf8"),
            "newer-post-capture-edit\n",
          );
          const afterEditedRow = Option.getOrThrow(
            yield* store.findPlacementById(instEdited.placementId),
          );
          assert.deepStrictEqual(afterEditedRow.realizations[0]?.entryIdentity, editedIdentity);
          assert.strictEqual(
            (yield* storedRealization)[0]?.checkout_locator_json,
            legacyRows[0]?.checkout_locator_json,
          );
          assert.strictEqual(afterEditedRow.placement.rowVersion, 2);
          assert.strictEqual(afterEditedRow.placement.installedFingerprint, origInstalledFp);
          assert.notStrictEqual(afterEditedRow.realizations[0]?.treeFingerprint, origTreeFp);

          // (d) Durably marked published leaf (update-copy with publish-copy marked done, quarantine cleared) ->
          // reconciles placement row to published v2 revision and identity!
          const leafPublished = "ack-published-v2";
          const leafPublishedPath = fx.path.join(fx.repo, ".agents", "skills", leafPublished);
          const instPublished = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leafPublished,
            ref: v1Ref,
            requestId: "req-ack-inst-pub",
          });
          blockDiscard = true;
          const updPrev = yield* placements.previewCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instPublished.placementId,
            ref: v2Ref,
          });
          assert.strictEqual(updPrev.status, "ready");
          if (updPrev.status !== "ready") return;
          const updRes = yield* placements.applyCopyUpdate({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: updPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-upd-pub"),
          });
          blockDiscard = false;
          assert.strictEqual(updRes.operation.status, "repair-required");
          const updOpId = updRes.operation.opId;
          // Clear quarantine slot; leaf holds durably published v2!
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${updOpId}`), {
            recursive: true,
            force: true,
          });
          const publishedIno = NodeFS.lstatSync(leafPublishedPath, { bigint: true }).ino;

          const ackPubPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: updOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPubPrev.status, "ready");
          if (ackPubPrev.status !== "ready") return;
          assert.strictEqual(ackPubPrev.disclosures.reconciledLeafState, "published-tree");
          assert.isFalse(ackPubPrev.disclosures.releasesOwnership);

          const ackPubRes = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackPubPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-ack-apply-pub"),
          });
          assert.strictEqual(ackPubRes.operation.status, "applied");
          const afterPubRow = Option.getOrThrow(
            yield* store.findPlacementById(instPublished.placementId),
          );
          assert.strictEqual(afterPubRow.placement.packageId, v2Ref.packageId);
          assert.strictEqual(afterPubRow.placement.revisionId, v2Ref.revisionId);
          assert.strictEqual(afterPubRow.placement.rowVersion, 2);
          assert.strictEqual(afterPubRow.realizations[0]?.entryIdentity?.ino, publishedIno);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishCopy: (proof, expected, opId, copyPlan) => {
                  if (failPublishCopyOnce) {
                    failPublishCopyOnce = false;
                    NodeFS.mkdirSync(fx.path.join(fx.repo, `.t3-skill-stage-${opId}`), {
                      recursive: true,
                    });
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.publishCopy(proof, expected, opId, copyPlan);
                },
                observe: (...args) => {
                  const [proof, slot] = args;
                  if (slot !== undefined || nextOccupant === undefined)
                    return real.observe(...args);
                  assert.isTrue("entry" in proof && proof.entry.kind === "absent");
                  const occupant = nextOccupant;
                  nextOccupant = undefined;
                  return Effect.succeed(occupant);
                },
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
    "acknowledges verified-gone checkouts (worktree, deleted registered project, and expired undo-remove source) with ZERO worker calls and rejects reappearing replacement directories",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const wt = fx.createWorktree("gone-ack", ThreadId.make("thread-gone-ack"));
        const wt2 = fx.createWorktree("gone-undo-rem", ThreadId.make("thread-gone-undo-rem"));

        let blockDiscard = false;
        let failPublishArchiveOnce = false;
        let wtRemoveOpId!: SkillOperationId;
        let wtPlacementId!: SkillPlacementId;
        let wtUndoRemOpId!: SkillOperationId;
        let wtSourceRemOpId!: SkillOperationId;
        let regRemoveOpId!: SkillOperationId;
        let regPlacementId!: SkillPlacementId;

        // Phase 1: create repair-required operations in worktree 1, worktree 2 (undo-remove), and registered repo.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-gone",
            componentId: "gone-skill",
            skillMd: "---\nname: gone-skill\ndescription: gone\n---\n# gone\n",
          });

          // (1) Worktree 1 remove-copy -> repair-required with archive.
          const wtInst = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt.threadId },
            leaf: "gone-wt-leaf",
            ref,
            requestId: "req-gone-wt-inst",
          });
          wtPlacementId = wtInst.placementId;
          blockDiscard = true;
          const wtRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: wtInst.placementId,
          });
          assert.strictEqual(wtRemPrev.status, "ready");
          if (wtRemPrev.status !== "ready") return;
          const wtRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wtRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-wt-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(wtRemRes.operation.status, "repair-required");
          wtRemoveOpId = wtRemRes.operation.opId;

          // (2) Worktree 2 undo-remove-copy -> repair-required pinning an aged (>31d / >105 rows) source remove-copy.
          const wt2Inst = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt2.threadId },
            leaf: "gone-wt2-leaf",
            ref,
            requestId: "req-gone-wt2-inst",
          });
          const wt2RemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: wt2Inst.placementId,
          });
          assert.strictEqual(wt2RemPrev.status, "ready");
          if (wt2RemPrev.status !== "ready") return;
          const wt2RemApplied = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wt2RemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-wt2-rem"),
          });
          assert.strictEqual(wt2RemApplied.operation.status, "applied");
          wtSourceRemOpId = wt2RemApplied.operation.opId;

          failPublishArchiveOnce = true;
          const wt2UndoPrev = yield* placements.previewCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtSourceRemOpId,
          });
          assert.strictEqual(wt2UndoPrev.status, "ready");
          if (wt2UndoPrev.status !== "ready") return;
          const wt2UndoRes = yield* placements.applyCopyUndo({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wt2UndoPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-wt2-undo"),
          });
          assert.strictEqual(wt2UndoRes.operation.status, "repair-required");
          wtUndoRemOpId = wt2UndoRes.operation.opId;

          const nowMs = yield* Clock.currentTimeMillis;
          const oldMs = nowMs - 31 * 24 * 60 * 60 * 1000;
          yield* sql`
            UPDATE skill_operations SET created_at = ${oldMs}, finished_at = ${oldMs}
            WHERE op_id = ${wtSourceRemOpId}
          `;
          yield* sql`
            WITH RECURSIVE filler(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM filler WHERE i < 105)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('f3%030x', i), 'fixture', 'gone-fill:' || i, 'gone-fill:' || i,
              'update', 1, 'conflict', ${"a".repeat(64)}, '{}', 0, ${nowMs - 2000}, ${nowMs - 1000}
            FROM filler
          `;

          // (3) Registered project remove-copy -> repair-required (will delete BOTH dir AND project row!).
          const regInst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "gone-reg-leaf",
            ref,
            requestId: "req-gone-reg-inst",
          });
          regPlacementId = regInst.placementId;
          blockDiscard = true;
          const regRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: regInst.placementId,
          });
          assert.strictEqual(regRemPrev.status, "ready");
          if (regRemPrev.status !== "ready") return;
          const regRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-reg-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(regRemRes.operation.status, "repair-required");
          regRemoveOpId = regRemRes.operation.opId;
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                publishArchive: (proof, expected, opId, archive) => {
                  if (failPublishArchiveOnce) {
                    failPublishArchiveOnce = false;
                    NodeFS.mkdirSync(fx.path.join(wt2.worktreePath, `.t3-skill-stage-${opId}`), {
                      recursive: true,
                    });
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.publishArchive(proof, expected, opId, archive);
                },
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
              }),
            }),
          ),
        );

        // Delete worktree 1 and worktree 2 directories on disk (while main repo remains readable!).
        NodeFS.rmSync(wt.worktreePath, { recursive: true, force: true });
        NodeFS.rmSync(wt2.worktreePath, { recursive: true, force: true });

        // Phase 2: Run verified-gone acknowledgements with a worker spy counting EVERY worker call.
        let totalWorkerCalls = 0;
        const countingWorker = (
          real: Worker.SkillMutationWorker["Service"],
        ): Worker.SkillMutationWorker["Service"] => ({
          ...real,
          dispatch: (job) => {
            totalWorkerCalls += 1;
            return real.dispatch(job);
          },
          observe: (...args) => {
            totalWorkerCalls += 1;
            return real.observe(...args);
          },
          restore: (...args) => {
            totalWorkerCalls += 1;
            return real.restore(...args);
          },
          publishArchive: (...args) => {
            totalWorkerCalls += 1;
            return real.publishArchive(...args);
          },
          publishCopy: (...args) => {
            totalWorkerCalls += 1;
            return real.publishCopy(...args);
          },
          quarantine: (...args) => {
            totalWorkerCalls += 1;
            return real.quarantine(...args);
          },
          verifyArchive: (...args) => {
            totalWorkerCalls += 1;
            return real.verifyArchive(...args);
          },
        });

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          totalWorkerCalls = 0;

          // restore and restore-saved refuse checkout-gone.
          const refRestore = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtRemoveOpId,
            disposition: "restore",
          });
          assert.strictEqual(refRestore.status, "refused");
          if (refRestore.status === "refused") {
            assert.strictEqual(refRestore.reason, "checkout-gone");
            assert.deepStrictEqual(refRestore.offeredDispositions, ["acknowledge"]);
          }
          const refSaved = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtRemoveOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(refSaved.status, "refused");
          if (refSaved.status === "refused") {
            assert.strictEqual(refSaved.reason, "checkout-gone");
          }

          // Preview verified-gone acknowledge -> distinct review!
          const gonePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtRemoveOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(gonePrev.status, "ready");
          if (gonePrev.status !== "ready") return;
          assert.strictEqual(gonePrev.disposition, "acknowledge");
          assert.strictEqual(gonePrev.finishDisposition, "checkout-gone");
          assert.deepStrictEqual(gonePrev.steps, ["record-repair-ack"]);
          assert.deepStrictEqual(gonePrev.offeredDispositions, ["acknowledge"]);
          assert.isTrue(gonePrev.disclosures.checkoutGone);
          assert.isTrue(gonePrev.disclosures.releasesOwnership);
          assert.isTrue(gonePrev.disclosures.dropsSavedUndo);
          assert.strictEqual(gonePrev.disclosures.reconciledLeafState, "checkout-gone");
          assert.include(gonePrev.disclosures.reviewSummary ?? "", "deleted or moved");
          assert.include(gonePrev.disclosures.reviewSummary ?? "", "contents are untouched");
          assert.include(gonePrev.disclosures.reviewSummary ?? "", "no longer manages");
          assert.include(gonePrev.disclosures.reviewSummary ?? "", "saved Undo copy is deleted");
          assert.strictEqual(totalWorkerCalls, 0);

          // If a replacement directory appears at the old worktree path before Apply -> MUST refuse "changed"!
          NodeFS.mkdirSync(wt.worktreePath, { recursive: true });
          const reappearRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: gonePrev.reviewId,
              requestId: SkillOperationRequestId.make("req-gone-reappeared"),
            }),
          );
          assert.isTrue(Result.isFailure(reappearRes));
          if (Result.isFailure(reappearRes)) {
            assert.strictEqual(reappearRes.failure.reason, "changed");
          }
          NodeFS.rmSync(wt.worktreePath, { recursive: true, force: true });

          // Fresh preview + apply with ZERO worker calls!
          const gonePrev2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtRemoveOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(gonePrev2.status, "ready");
          if (gonePrev2.status !== "ready") return;
          const goneApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: gonePrev2.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-wt-ack"),
          });
          assert.strictEqual(goneApplied.operation.status, "applied");
          assert.strictEqual(goneApplied.operation.finishDetails?.reason, "checkout-gone");
          assert.strictEqual(totalWorkerCalls, 0);
          assert.isFalse(NodeFS.existsSync(wt.worktreePath));
          assert.isTrue(Option.isNone(yield* store.findPlacementById(wtPlacementId)));
          assert.strictEqual(
            (yield* journal.findById(wtRemoveOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, wtRemoveOpId)));

          // Worktree 2 verified-gone undo-remove-copy -> retires undo-remove, unpins & evicts expired remove-copy!
          const goneUndoPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtUndoRemOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(goneUndoPrev.status, "ready");
          if (goneUndoPrev.status !== "ready") return;
          assert.strictEqual(goneUndoPrev.finishDisposition, "checkout-gone");
          assert.isTrue(goneUndoPrev.disclosures.unpinsSourceUndo);
          const goneUndoApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: goneUndoPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-wt2-ack"),
          });
          assert.strictEqual(goneUndoApplied.operation.status, "applied");
          assert.strictEqual(goneUndoApplied.operation.finishDetails?.reason, "checkout-gone");
          assert.strictEqual(totalWorkerCalls, 0);
          assert.isUndefined(yield* journal.findById(wtSourceRemOpId, { includePaths: false }));
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, wtSourceRemOpId)));

          // Delete BOTH registered repo directory AND mark project deleted -> verified-gone acknowledge still succeeds!
          NodeFS.rmSync(fx.repo, { recursive: true, force: true });
          const proj = fx.rows.projects.get(PROJECT_1)!;
          fx.rows.projects.set(PROJECT_1, { ...proj, deletedAt: AT });
          yield* sql`UPDATE projection_projects SET deleted_at = ${AT} WHERE project_id = ${PROJECT_1}`;

          const regGonePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: regRemoveOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(regGonePrev.status, "ready");
          if (regGonePrev.status !== "ready") return;
          assert.strictEqual(regGonePrev.finishDisposition, "checkout-gone");
          const regGoneApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regGonePrev.reviewId,
            requestId: SkillOperationRequestId.make("req-gone-reg-ack"),
          });
          assert.strictEqual(regGoneApplied.operation.status, "applied");
          assert.strictEqual(regGoneApplied.operation.finishDetails?.reason, "checkout-gone");
          assert.strictEqual(totalWorkerCalls, 0);
          assert.isTrue(Option.isNone(yield* store.findPlacementById(regPlacementId)));
          assert.strictEqual(
            (yield* journal.findById(regRemoveOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, regRemoveOpId)));
        }).pipe(Effect.provide(fx.buildRuntimeLayer({ wrapWorker: countingWorker })));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "covers a failed repair child with one single acknowledgement (present and verified-gone) and bypasses 256 MiB / 100-row saturation to release debt",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        const wt = fx.createWorktree("prior-gone", ThreadId.make("thread-prior-gone"));

        let blockDiscard = false;
        let failUpdateCasOnce = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const store = yield* SkillPlacementStore;
          const journal = yield* Journal.SkillOperationJournal;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-prior-ack",
            componentId: "prior-skill",
            skillMd: "---\nname: prior-skill\ndescription: prior\n---\n# prior\n",
          });

          // (1) Present checkout with priorRepairId:
          // Fail remove-copy -> repair-required; then fail repair restore at commit rollback -> priorRepairId repair-required!
          const leaf1 = "prior-present";
          const inst1 = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: leaf1,
            ref,
            requestId: "req-prior-inst1",
          });
          blockDiscard = true;
          const rem1Prev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst1.placementId,
          });
          assert.strictEqual(rem1Prev.status, "ready");
          if (rem1Prev.status !== "ready") return;
          const rem1Res = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rem1Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-rem1"),
          });
          blockDiscard = false;
          const parent1OpId = rem1Res.operation.opId;

          const rep1Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent1OpId,
            disposition: "restore",
          });
          assert.strictEqual(rep1Prev.status, "ready");
          if (rep1Prev.status !== "ready") return;
          failUpdateCasOnce = true;
          const rep1Res = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rep1Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-rep1-fail"),
          });
          assert.strictEqual(rep1Res.operation.status, "repair-required");
          const prior1Id = rep1Res.operation.opId;

          // Second filesystem repair MUST refuse target-conflict (no recursive repair chain).
          const fsBlocked = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent1OpId,
            disposition: "restore",
          });
          assert.strictEqual(fsBlocked.status, "refused");
          if (fsBlocked.status === "refused") {
            assert.strictEqual(fsBlocked.reason, "target-conflict");
          }

          // If a slot attributed to prior1Id exists, acknowledge refuses repair-manual-clear!
          const priorSlot = fx.path.join(fx.repo, `.t3-skill-stage-${prior1Id}`);
          NodeFS.mkdirSync(priorSlot, { recursive: true });
          const priorSlotBlocked = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent1OpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(priorSlotBlocked.status, "refused");
          if (priorSlotBlocked.status === "refused") {
            assert.strictEqual(priorSlotBlocked.reason, "repair-manual-clear");
          }
          NodeFS.rmSync(priorSlot, { recursive: true, force: true });

          // Clear -> ONE acknowledge retires BOTH parent1OpId and prior1Id and reconciles restored leaf!
          const ack1Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent1OpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ack1Prev.status, "ready");
          if (ack1Prev.status !== "ready") return;
          assert.strictEqual(ack1Prev.priorRepairId, prior1Id);
          assert.strictEqual(ack1Prev.finishDisposition, "resolved");
          assert.deepStrictEqual(ack1Prev.offeredDispositions, ["acknowledge"]);

          const ack1Applied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ack1Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-ack1"),
          });
          assert.strictEqual(ack1Applied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(parent1OpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.strictEqual(
            (yield* journal.findById(prior1Id, { includePaths: false }))?.status,
            "retired",
          );
          const remainingClaims1 = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id IN (${parent1OpId}, ${prior1Id}, ${ack1Applied.operation.opId})
          `;
          assert.strictEqual(remainingClaims1[0]?.count, 0);
          assert.isTrue(Option.isSome(yield* store.findPlacementById(inst1.placementId)));

          // (2) Verified-gone checkout with priorRepairId -> ONE verified-gone acknowledge retires BOTH!
          const inst2 = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt.threadId },
            leaf: "prior-wt-leaf",
            ref,
            requestId: "req-prior-inst2",
          });
          blockDiscard = true;
          const rem2Prev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst2.placementId,
          });
          assert.strictEqual(rem2Prev.status, "ready");
          if (rem2Prev.status !== "ready") return;
          const rem2Res = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rem2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-rem2"),
          });
          blockDiscard = false;
          const parent2OpId = rem2Res.operation.opId;

          const rep2Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent2OpId,
            disposition: "restore",
          });
          assert.strictEqual(rep2Prev.status, "ready");
          if (rep2Prev.status !== "ready") return;
          failUpdateCasOnce = true;
          const rep2Res = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rep2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-rep2-fail"),
          });
          assert.strictEqual(rep2Res.operation.status, "repair-required");
          const prior2Id = rep2Res.operation.opId;

          // Delete worktree -> ONE verified-gone acknowledge retires BOTH parent2OpId and prior2Id!
          NodeFS.rmSync(wt.worktreePath, { recursive: true, force: true });
          const ack2Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent2OpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ack2Prev.status, "ready");
          if (ack2Prev.status !== "ready") return;
          assert.strictEqual(ack2Prev.priorRepairId, prior2Id);
          assert.strictEqual(ack2Prev.finishDisposition, "checkout-gone");

          const ack2Applied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ack2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-prior-ack2"),
          });
          assert.strictEqual(ack2Applied.operation.status, "applied");
          assert.strictEqual(ack2Applied.operation.finishDetails?.reason, "checkout-gone");
          assert.strictEqual(
            (yield* journal.findById(parent2OpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.strictEqual(
            (yield* journal.findById(prior2Id, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(inst2.placementId)));

          // (3) End-to-end saturation through SkillPlacements:
          // Create a repair-required op + an extra installed Copy, then saturate 256 MiB bytes & 100 pinned terminal rows!
          const instSatTarget = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "sat-repair-leaf",
            ref,
            requestId: "req-sat-inst1",
          });
          const instBlockedNormal = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "sat-normal-leaf",
            ref,
            requestId: "req-sat-inst2",
          });
          blockDiscard = true;
          const remSatPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instSatTarget.placementId,
          });
          assert.strictEqual(remSatPrev.status, "ready");
          if (remSatPrev.status !== "ready") return;
          const remSatRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remSatPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-sat-rem"),
          });
          blockDiscard = false;
          const satParentOpId = remSatRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${satParentOpId}`), {
            recursive: true,
            force: true,
          });

          // Pin satParentOpId's undo_of_op_id to a 100th pinned terminal row AND saturate 256 MiB total bytes + 99 other pinned terminal rows!
          const nowMs = yield* Clock.currentTimeMillis;
          const perRowMax = 16 * 1024 * 1024;
          const pinnedRowsSql = yield* sql<{ readonly bytes: number }>`
            SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes
            FROM skill_operations WHERE status <> 'retired'
          `;
          const sixteenthRowBytes = Math.max(0, perRowMax - (pinnedRowsSql[0]?.bytes ?? 0));
          // Insert 99 applied rows pinned by 99 repair-required undo children (16 rows x 16 MiB = 256 MiB total!)
          // + 100th applied row pinned by satParentOpId!
          yield* sql`
            WITH RECURSIVE pin(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM pin WHERE i < 99)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, preimage_ref, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('a1%030x', i), 'fixture', 'sat-pin-t:' || i, 'sat-pin-t:' || i,
              'update', 1, 'applied', ${"a".repeat(64)}, '{}',
              CASE WHEN i <= 16 THEN printf('a1%030x', i) ELSE NULL END,
              CASE WHEN i <= 15 THEN ${perRowMax} WHEN i = 16 THEN ${sixteenthRowBytes} ELSE 0 END,
              ${nowMs - 5000}, ${nowMs - 4000}
            FROM pin
          `;
          yield* sql`
            WITH RECURSIVE pin(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM pin WHERE i < 99)
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, undo_of_op_id, reserved_bytes,
              created_at, finished_at
            )
            SELECT printf('b1%030x', i), 'fixture', 'sat-pin-u:' || i, 'sat-pin-u:' || i,
              'update', 1, 'repair-required', ${"a".repeat(64)}, '{}', printf('a1%030x', i), 0,
              ${nowMs - 3000}, ${nowMs - 2000}
            FROM pin
          `;
          const hundredthTerminal = "a10000000000000000000000000000ff";
          yield* sql`
            INSERT INTO skill_operations (
              op_id, issuer_session_id, request_id, target_identity, operation_kind,
              schema_version, status, precondition_digest, plan_json, reserved_bytes,
              created_at, finished_at
            ) VALUES (
              ${hundredthTerminal}, 'fixture', 'sat-pin-100', 'sat-pin-100',
              'remove-copy', 1, 'applied', ${"a".repeat(64)}, '{}', 0,
              ${nowMs - 5000}, ${nowMs - 4000}
            )
          `;
          yield* sql`
            UPDATE skill_operations SET undo_of_op_id = ${hundredthTerminal}
            WHERE op_id = ${satParentOpId}
          `;

          // Normal operation (remove-copy on instBlockedNormal) MUST refuse undo-capacity under saturation!
          const normalPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instBlockedNormal.placementId,
          });
          assert.strictEqual(normalPrev.status, "ready");
          if (normalPrev.status !== "ready") return;
          const normalBlocked = yield* Effect.result(
            placements.applyCopyRemove({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: normalPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-sat-normal-blocked"),
            }),
          );
          assert.isTrue(Result.isFailure(normalBlocked));
          if (Result.isFailure(normalBlocked)) {
            assert.strictEqual(normalBlocked.failure.reason, "undo-capacity");
          }

          // Acknowledge on satParentOpId SUCCEEDS under full 256 MiB / 100-pin saturation and releases the pin!
          const satAckPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: satParentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(satAckPrev.status, "ready");
          if (satAckPrev.status !== "ready") return;
          const satAckApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: satAckPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-sat-ack-succeeds"),
          });
          assert.strictEqual(satAckApplied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(satParentOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, satParentOpId)));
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
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "refuses changed at Apply when savedArchive or offeredDispositions drift between Preview and Apply (R-88)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r88-drift",
            componentId: "r88-skill",
            skillMd: "---\nname: r88-skill\ndescription: r88\n---\n# r88\n",
            supportFiles: [{ path: "payload.txt", bytes: "last-copy-bytes\n" }],
          });
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r88-ack-drift",
            ref,
            requestId: "req-r88-inst",
          });

          // Remove Copy fails at discard -> repair-required with intact quarantine + saved archive.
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
            requestId: SkillOperationRequestId.make("req-r88-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          const parentOpId = remRes.operation.opId;

          // Move quarantine out of checkout so leaf is absent and slots are absent; archive is the last copy.
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`), {
            recursive: true,
            force: true,
          });
          const archiveDir = fx.path.join(fx.undoRoot, parentOpId);
          const archiveFile = fx.path.join(archiveDir, "0.bin");
          const validArchiveBytes = NodeFS.readFileSync(archiveFile);

          // Temporarily corrupt one byte so real worker verifyArchive returns unverifiable at Preview.
          const corrupted = Buffer.from(validArchiveBytes);
          corrupted[corrupted.byteLength - 1] = corrupted[corrupted.byteLength - 1]! ^ 0xff;
          NodeFS.writeFileSync(archiveFile, corrupted, { mode: 0o600 });

          const savedRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedRefused.status, "refused");
          if (savedRefused.status === "refused") {
            assert.strictEqual(savedRefused.reason, "undo-unavailable");
          }

          const ackPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPrev.status, "ready");
          if (ackPrev.status !== "ready") return;
          assert.deepStrictEqual(ackPrev.offeredDispositions, ["acknowledge"]);

          // Archive is intact and verifiable again before Apply -> row 13 (restore-saved + acknowledge).
          NodeFS.writeFileSync(archiveFile, validArchiveBytes, { mode: 0o600 });

          const applyRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: ackPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r88-ack-apply"),
            }),
          );
          assert.isTrue(Result.isFailure(applyRes));
          if (Result.isFailure(applyRes)) {
            assert.strictEqual(applyRes.failure.reason, "changed");
          }
          // Parent MUST remain repair-required and the valid archive MUST still be on disk!
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(NodeFS.existsSync(archiveFile));
          assert.deepStrictEqual(NodeFS.readFileSync(archiveFile), validArchiveBytes);

          // Also verify restore seal binds savedArchive state: preview restore with archive verified,
          // remove archive before Apply -> restore seal MUST refuse changed (even though restore does not read archive).
          const inst2 = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r88-restore-drift",
            ref,
            requestId: "req-r88-inst2",
          });
          blockDiscard = true;
          const rem2Prev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst2.placementId,
          });
          assert.strictEqual(rem2Prev.status, "ready");
          if (rem2Prev.status !== "ready") return;
          const rem2Res = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: rem2Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-r88-rem2"),
          });
          blockDiscard = false;
          const parent2OpId = rem2Res.operation.opId;

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parent2OpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;

          // Delete saved archive between Preview and Apply -> decision input savedArchive drifted verified -> missing.
          NodeFS.rmSync(fx.path.join(fx.undoRoot, parent2OpId), { recursive: true, force: true });
          const restoreDrift = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: restorePrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r88-restore-apply"),
            }),
          );
          assert.isTrue(Result.isFailure(restoreDrift));
          if (Result.isFailure(restoreDrift)) {
            assert.strictEqual(restoreDrift.failure.reason, "changed");
          }
          assert.strictEqual(
            (yield* journal.findById(parent2OpId, { includePaths: false }))?.status,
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
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "allows acknowledge Apply after .git/info/exclude drift while restore and restore-saved still refuse changed (R-88 / A.29)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r88-exclude-narrow",
            componentId: "r88-exclude-skill",
            skillMd: "---\nname: r88-exclude-skill\ndescription: r88 exclude\n---\n# r88\n",
            supportFiles: [{ path: "payload.txt", bytes: "exclude-narrow-bytes\n" }],
          });
          const excludePath = fx.path.join(fx.repo, ".git", "info", "exclude");

          // 1. Acknowledge MUST NOT be refused when only .git/info/exclude changes between Preview and Apply.
          const instAck = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r88-exclude-ack",
            ref,
            requestId: "req-r88-ex-inst-ack",
          });
          blockDiscard = true;
          const remAckPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instAck.placementId,
          });
          assert.strictEqual(remAckPrev.status, "ready");
          if (remAckPrev.status !== "ready") return;
          const remAckRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remAckPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r88-ex-rem-ack"),
          });
          blockDiscard = false;
          assert.strictEqual(remAckRes.operation.status, "repair-required");
          const ackParentOpId = remAckRes.operation.opId;

          // Clear quarantine so row 13 offers ["restore-saved", "acknowledge"].
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${ackParentOpId}`), {
            recursive: true,
            force: true,
          });

          const ackPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: ackParentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPrev.status, "ready");
          if (ackPrev.status !== "ready") return;
          assert.deepStrictEqual(ackPrev.offeredDispositions, ["restore-saved", "acknowledge"]);

          // Mutate only .git/info/exclude between Preview and Apply (flips needsOwnedGitExclude false -> true).
          NodeFS.writeFileSync(excludePath, "# user-edited exclude\n", "utf8");

          const ackApply = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r88-ex-apply-ack"),
          });
          assert.strictEqual(ackApply.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(ackParentOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(instAck.placementId)));
          // Acknowledge never touches .git/info/exclude.
          assert.strictEqual(NodeFS.readFileSync(excludePath, "utf8"), "# user-edited exclude\n");

          // 2. restore-saved MUST still refuse changed when .git/info/exclude changes between Preview and Apply.
          const instSaved = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r88-exclude-restore-saved",
            ref,
            requestId: "req-r88-ex-inst-saved",
          });
          blockDiscard = true;
          const remSavedPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instSaved.placementId,
          });
          assert.strictEqual(remSavedPrev.status, "ready");
          if (remSavedPrev.status !== "ready") return;
          const remSavedRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remSavedPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r88-ex-rem-saved"),
          });
          blockDiscard = false;
          assert.strictEqual(remSavedRes.operation.status, "repair-required");
          const savedParentOpId = remSavedRes.operation.opId;

          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${savedParentOpId}`), {
            recursive: true,
            force: true,
          });

          const savedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: savedParentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedPrev.status, "ready");
          if (savedPrev.status !== "ready") return;

          NodeFS.writeFileSync(excludePath, "# user-edited exclude before restore-saved\n", "utf8");
          const savedApply = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: savedPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r88-ex-apply-saved"),
            }),
          );
          assert.isTrue(Result.isFailure(savedApply));
          if (Result.isFailure(savedApply)) {
            assert.strictEqual(savedApply.failure.reason, "changed");
          }
          assert.strictEqual(
            (yield* journal.findById(savedParentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          // 3. restore MUST still refuse changed when .git/info/exclude changes between Preview and Apply.
          const instRestore = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r88-exclude-restore",
            ref,
            requestId: "req-r88-ex-inst-restore",
          });
          blockDiscard = true;
          const remRestorePrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: instRestore.placementId,
          });
          assert.strictEqual(remRestorePrev.status, "ready");
          if (remRestorePrev.status !== "ready") return;
          const remRestoreRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remRestorePrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r88-ex-rem-restore"),
          });
          blockDiscard = false;
          assert.strictEqual(remRestoreRes.operation.status, "repair-required");
          const restoreParentOpId = remRestoreRes.operation.opId;

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: restoreParentOpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;

          NodeFS.writeFileSync(excludePath, "# user-edited exclude before restore\n", "utf8");
          const restoreApply = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: restorePrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r88-ex-apply-restore"),
            }),
          );
          assert.isTrue(Result.isFailure(restoreApply));
          if (Result.isFailure(restoreApply)) {
            assert.strictEqual(restoreApply.failure.reason, "changed");
          }
          assert.strictEqual(
            (yield* journal.findById(restoreParentOpId, { includePaths: false }))?.status,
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
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "refuses Preview with busy or storage-error on worker and SQL inspection failures instead of collapsing to table states (R-89)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let failListLeftovers = false;
        let failQuarantineObserve = false;
        let failLeafObserve = false;
        let failVerifyArchiveWorker = false;
        let failLocateUndoSql = false;
        let failUndoRootOpen: "EACCES" | "EMFILE" | null = null;
        let failUndoOpDirOpen: "EACCES" | "EMFILE" | null = null;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r89-inspect",
            componentId: "r89-skill",
            skillMd: "---\nname: r89-skill\ndescription: r89\n---\n# r89\n",
            supportFiles: [{ path: "data.txt", bytes: "r89-payload\n" }],
          });
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r89-inspect-skill",
            ref,
            requestId: "req-r89-inst",
          });

          // Create a repair-required Remove with intact quarantine + verified archive.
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
            requestId: SkillOperationRequestId.make("req-r89-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          const opId = remRes.operation.opId;

          // 1. listLeftovers worker failure -> Preview refuses busy (never unavailable/unreadable).
          failListLeftovers = true;
          const leftoversRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore",
          });
          failListLeftovers = false;
          assert.strictEqual(leftoversRefused.status, "refused");
          if (leftoversRefused.status === "refused") {
            assert.strictEqual(leftoversRefused.reason, "busy");
            assert.deepStrictEqual(leftoversRefused.offeredDispositions, []);
          }

          // 2. Quarantine observe worker failure -> Preview refuses busy (never foreign / repair-manual-clear).
          failQuarantineObserve = true;
          const quarantineRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore",
          });
          failQuarantineObserve = false;
          assert.strictEqual(quarantineRefused.status, "refused");
          if (quarantineRefused.status === "refused") {
            assert.strictEqual(quarantineRefused.reason, "busy");
            assert.deepStrictEqual(quarantineRefused.offeredDispositions, []);
          }

          // 3a. Leaf observe worker failure (leaf absent) -> Preview refuses busy (never other-tree / acknowledge).
          failLeafObserve = true;
          const absentLeafRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failLeafObserve = false;
          assert.strictEqual(absentLeafRefused.status, "refused");
          if (absentLeafRefused.status === "refused") {
            assert.strictEqual(absentLeafRefused.reason, "busy");
            assert.deepStrictEqual(absentLeafRefused.offeredDispositions, []);
          }

          // Remove quarantine so we can inspect absent-slot + present-leaf and archive seams cleanly.
          const leafPath = fx.path.join(fx.repo, ".agents", "skills", "r89-inspect-skill");
          const tempForeignPath = fx.path.join(fx.repo, ".agents", "skills", "r89-foreign-staging");
          NodeFS.mkdirSync(tempForeignPath, { recursive: true });
          NodeFS.writeFileSync(fx.path.join(tempForeignPath, "note.txt"), "foreign\n");
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${opId}`), {
            recursive: true,
            force: true,
          });
          NodeFS.renameSync(tempForeignPath, leafPath);

          // 3b. Leaf observe worker failure (leaf present directory) -> Preview refuses busy (never other-tree / ready ack).
          failLeafObserve = true;
          const presentLeafRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failLeafObserve = false;
          assert.strictEqual(presentLeafRefused.status, "refused");
          if (presentLeafRefused.status === "refused") {
            assert.strictEqual(presentLeafRefused.reason, "busy");
            assert.deepStrictEqual(presentLeafRefused.offeredDispositions, []);
          }

          // Remove foreign leaf so checkout is leaf=absent, slots=absent, archive=verified (row 13).
          NodeFS.rmSync(leafPath, { recursive: true, force: true });

          // 4. locateUndo SQL error -> Preview refuses storage-error (never missing / ready ack).
          failLocateUndoSql = true;
          const sqlRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failLocateUndoSql = false;
          assert.strictEqual(sqlRefused.status, "refused");
          if (sqlRefused.status === "refused") {
            assert.strictEqual(sqlRefused.reason, "storage-error");
            assert.deepStrictEqual(sqlRefused.offeredDispositions, []);
          }

          // 4b. Real locateUndo undo-root open failure (EACCES) -> Preview refuses storage-error (never missing).
          failUndoRootOpen = "EACCES";
          const undoRootRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failUndoRootOpen = null;
          assert.strictEqual(undoRootRefused.status, "refused");
          if (undoRootRefused.status === "refused") {
            assert.strictEqual(undoRootRefused.reason, "storage-error");
            assert.deepStrictEqual(undoRootRefused.offeredDispositions, []);
          }

          // 4c. Real locateUndo operation-dir open failure (EMFILE) -> Preview refuses storage-error (never missing).
          failUndoOpDirOpen = "EMFILE";
          const undoOpDirRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failUndoOpDirOpen = null;
          assert.strictEqual(undoOpDirRefused.status, "refused");
          if (undoOpDirRefused.status === "refused") {
            assert.strictEqual(undoOpDirRefused.reason, "storage-error");
            assert.deepStrictEqual(undoOpDirRefused.offeredDispositions, []);
          }

          // 5. verifyArchive worker/transport failure -> Preview refuses busy (never unverifiable / ready ack).
          failVerifyArchiveWorker = true;
          const verifyWorkerRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failVerifyArchiveWorker = false;
          assert.strictEqual(verifyWorkerRefused.status, "refused");
          if (verifyWorkerRefused.status === "refused") {
            assert.strictEqual(verifyWorkerRefused.reason, "busy");
            assert.deepStrictEqual(verifyWorkerRefused.offeredDispositions, []);
            assert.notProperty(verifyWorkerRefused, "wirePreview");
          }

          // 6. Apply seal preserves busy and storage-error instead of flattening to changed.
          const readyAck = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(readyAck.status, "ready");
          if (readyAck.status !== "ready") return;
          assert.deepStrictEqual(readyAck.offeredDispositions, ["restore-saved", "acknowledge"]);

          failVerifyArchiveWorker = true;
          const applyBusy = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: readyAck.reviewId,
              requestId: SkillOperationRequestId.make("req-r89-apply-busy"),
            }),
          );
          failVerifyArchiveWorker = false;
          assert.isTrue(Result.isFailure(applyBusy));
          if (Result.isFailure(applyBusy)) {
            assert.strictEqual(applyBusy.failure.reason, "busy");
          }

          const readyAck2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(readyAck2.status, "ready");
          if (readyAck2.status !== "ready") return;

          failLocateUndoSql = true;
          const applySql = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: readyAck2.reviewId,
              requestId: SkillOperationRequestId.make("req-r89-apply-sql"),
            }),
          );
          failLocateUndoSql = false;
          assert.isTrue(Result.isFailure(applySql));
          if (Result.isFailure(applySql)) {
            assert.strictEqual(applySql.failure.reason, "storage-error");
          }

          // 7. Contrast: completed observations still enter their table states.
          //    (a) Corrupt archive byte -> real worker completes with ok: false -> unverifiable (acknowledge offered).
          const archiveFile = fx.path.join(fx.undoRoot, opId, "0.bin");
          const validBytes = NodeFS.readFileSync(archiveFile);
          const corruptBytes = Buffer.from(validBytes);
          corruptBytes[corruptBytes.byteLength - 1] =
            corruptBytes[corruptBytes.byteLength - 1]! ^ 0xff;
          NodeFS.writeFileSync(archiveFile, corruptBytes, { mode: 0o600 });
          const corruptAck = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(corruptAck.status, "ready");
          if (corruptAck.status === "ready") {
            assert.deepStrictEqual(corruptAck.offeredDispositions, ["acknowledge"]);
          }

          //    (b) Missing archive dir -> real locateUndo answers undo-unavailable -> missing (acknowledge offered).
          NodeFS.rmSync(fx.path.join(fx.undoRoot, opId), { recursive: true, force: true });
          const missingAck = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(missingAck.status, "ready");
          if (missingAck.status === "ready") {
            assert.deepStrictEqual(missingAck.offeredDispositions, ["acknowledge"]);
          }
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) => {
                  if (blockDiscard && job.op === "discard") {
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  if (failListLeftovers && job.op === "listLeftovers") {
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.dispatch(job);
                },
                observe: (...args) => {
                  const slot = args[1];
                  if (failQuarantineObserve && slot?.kind === "quarantine") {
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  if (failLeafObserve && slot === undefined) {
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.observe(...args);
                },
                verifyArchive: (locator) =>
                  failVerifyArchiveWorker
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.verifyArchive(locator),
              }),
              wrapJournal: (real) => ({
                ...real,
                locateUndo: (opId, expectedClass, purpose, options) =>
                  failLocateUndoSql
                    ? Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.UnknownError({
                            cause: new Error("simulated locateUndo SQL error"),
                          }),
                        }),
                      )
                    : real.locateUndo(opId, expectedClass, purpose, options),
              }),
              loadNative: (platform, arch) => {
                const real = openSkillTreeNative(platform, arch);
                return {
                  ...real,
                  native: {
                    ...real.native,
                    openRoot: (absPath) => {
                      if (failUndoRootOpen !== null && absPath === fx.undoRoot) {
                        throw new SkillTreeNativeError({
                          call: "openat",
                          code: failUndoRootOpen,
                          reason: "io",
                        });
                      }
                      return real.native.openRoot(absPath);
                    },
                    openDirectory: (fd, name) => {
                      if (failUndoOpDirOpen !== null) {
                        throw new SkillTreeNativeError({
                          call: "openat",
                          code: failUndoOpDirOpen,
                          reason: "io",
                        });
                      }
                      return real.native.openDirectory(fd, name);
                    },
                  },
                };
              },
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "acknowledges present-unregistered checkouts (deleted thread and repointed project) with ZERO worker calls while leaving leaf and slots untouched on disk (R-90)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const wt = fx.createWorktree("unreg-wt", ThreadId.make("thread-unreg-wt"));
        const otherRepo = fx.path.join(fx.root, "other-repointed-repo");
        initGitRepo(otherRepo);

        let blockDiscard = false;
        let wtOpId!: SkillOperationId;
        let wtPlacementId!: SkillPlacementId;
        let regOpId!: SkillOperationId;
        let regPlacementId!: SkillPlacementId;
        let wtLeafFile!: string;
        let wtSlotDir!: string;
        let regSlotDir!: string;

        // Phase 1: create repair-required operations in both a worktree and the registered checkout.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r90",
            componentId: "r90-skill",
            skillMd: "---\nname: r90-skill\ndescription: r90\n---\n# r90\n",
            supportFiles: [{ path: "payload.txt", bytes: "keep-on-disk\n" }],
          });

          // Worktree remove-copy fails at discard -> quarantine slot remains on disk; also place a user file at leaf.
          const wtInst = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt.threadId },
            leaf: "r90-wt-leaf",
            ref,
            requestId: "req-r90-wt-inst",
          });
          wtPlacementId = wtInst.placementId;
          blockDiscard = true;
          const wtRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: wtInst.placementId,
          });
          assert.strictEqual(wtRemPrev.status, "ready");
          if (wtRemPrev.status !== "ready") return;
          const wtRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wtRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r90-wt-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(wtRemRes.operation.status, "repair-required");
          wtOpId = wtRemRes.operation.opId;
          wtSlotDir = fx.path.join(wt.worktreePath, `.t3-skill-quarantine-${wtOpId}`);
          const wtLeafDir = fx.path.join(wt.worktreePath, ".agents", "skills", "r90-wt-leaf");
          NodeFS.mkdirSync(wtLeafDir, { recursive: true });
          wtLeafFile = fx.path.join(wtLeafDir, "user-file.txt");
          NodeFS.writeFileSync(wtLeafFile, "untouched-user-content\n");

          // Registered checkout remove-copy fails at discard -> quarantine slot remains on disk.
          const regInst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r90-reg-leaf",
            ref,
            requestId: "req-r90-reg-inst",
          });
          regPlacementId = regInst.placementId;
          blockDiscard = true;
          const regRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: regInst.placementId,
          });
          assert.strictEqual(regRemPrev.status, "ready");
          if (regRemPrev.status !== "ready") return;
          const regRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r90-reg-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(regRemRes.operation.status, "repair-required");
          regOpId = regRemRes.operation.opId;
          regSlotDir = fx.path.join(fx.repo, `.t3-skill-quarantine-${regOpId}`);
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
            }),
          ),
        );

        // Phase 2: delete the thread (worktree still present on disk) and repoint the project (repo still present),
        // then verify R-96a refuses checkout-unregistered while slots remain, and once cleared, Preview and Apply
        // finish with ZERO mutating worker calls and zero disk changes to the untouched skill folder.
        fx.rows.threads.delete(wt.threadId);
        let mutatingWorkerCalls = 0;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          mutatingWorkerCalls = 0;

          // (A) Deleted thread, worktree still present with leaf + quarantine slot.
          const restoreRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "restore",
          });
          assert.strictEqual(restoreRefused.status, "refused");
          if (restoreRefused.status === "refused") {
            assert.strictEqual(restoreRefused.reason, "checkout-unregistered");
            assert.deepStrictEqual(restoreRefused.offeredDispositions, []);
          }

          const savedRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedRefused.status, "refused");
          if (savedRefused.status === "refused") {
            assert.strictEqual(savedRefused.reason, "checkout-unregistered");
            assert.deepStrictEqual(savedRefused.offeredDispositions, []);
          }

          // R-96a: while wtSlotDir remains, acknowledge refuses naming wtSlotDir.
          const slotBlockedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(slotBlockedPrev.status, "refused");
          if (slotBlockedPrev.status === "refused") {
            assert.strictEqual(slotBlockedPrev.reason, "repair-manual-clear");
            assert.include(slotBlockedPrev.guidance, wtSlotDir);
            assert.strictEqual(slotBlockedPrev.wirePreview?.kind, "refused");
            assert.notInclude(slotBlockedPrev.wirePreview?.correctiveAction ?? "", wtSlotDir);
            const slot = slotBlockedPrev.wirePreview?.targets[0];
            assert.strictEqual(slot?.path, wtSlotDir);
            assert.deepStrictEqual(slot?.before, { entryKind: "other", treeFingerprint: null });
            assert.deepStrictEqual(slot?.before, slot?.after);
          }

          // Manually clear wtSlotDir (leaving wtLeafFile untouched) -> acknowledge now offers checkout-unregistered.
          NodeFS.rmSync(wtSlotDir, { recursive: true, force: true });
          const ackPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPrev.status, "ready");
          if (ackPrev.status !== "ready") return;
          assert.strictEqual(ackPrev.finishDisposition, "checkout-unregistered");
          assert.deepStrictEqual(ackPrev.offeredDispositions, ["acknowledge"]);
          assert.isTrue(ackPrev.disclosures.checkoutUnregistered);
          assert.isFalse(ackPrev.disclosures.checkoutGone);
          assert.isTrue(ackPrev.disclosures.releasesOwnership);
          assert.isTrue(ackPrev.disclosures.dropsSavedUndo);
          assert.deepStrictEqual(ackPrev.wirePreview.disclosures, ackPrev.disclosures);
          assert.deepStrictEqual(ackPrev.wirePreview.targets, []);
          assert.notProperty(ackPrev.wirePreview, "setupAcknowledgement");
          const summary = ackPrev.disclosures.reviewSummary ?? "";
          assert.include(summary, "still there");
          assert.include(summary, "no longer manages");
          assert.include(summary, "cannot restore into it");
          assert.include(summary, ".t3-skill-*");

          const ackApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: ackPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r90-wt-ack"),
          });
          assert.strictEqual(ackApplied.operation.status, "applied");
          assert.strictEqual(ackApplied.operation.finishDetails?.reason, "checkout-unregistered");

          // Parent retired, claims released, placement deleted, saved archive removed, ZERO mutating worker calls, leaf untouched!
          assert.strictEqual(
            (yield* journal.findById(wtOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(wtPlacementId)));
          const wtClaims = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_operation_claims
            WHERE op_id IN (${wtOpId}, ${ackApplied.operation.opId})
          `;
          assert.strictEqual(wtClaims[0]?.count, 0);
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, wtOpId)));
          assert.strictEqual(mutatingWorkerCalls, 0);
          assert.strictEqual(NodeFS.readFileSync(wtLeafFile, "utf8"), "untouched-user-content\n");

          // (B) Repointed project (also updated in projection_projects so live-check sees the repoint!),
          // registered checkout still present -> refused while regSlotDir remains, succeeds once cleared with ZERO mutating worker calls.
          fx.rows.projects.set(PROJECT_1, {
            ...fx.rows.projects.get(PROJECT_1)!,
            workspaceRoot: otherRepo,
          });
          yield* sql`
            UPDATE projection_projects SET workspace_root = ${otherRepo}
            WHERE project_id = ${PROJECT_1}
          `;

          const regBlockedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: regOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(regBlockedPrev.status, "refused");
          if (regBlockedPrev.status === "refused") {
            assert.strictEqual(regBlockedPrev.reason, "repair-manual-clear");
            assert.include(regBlockedPrev.guidance, regSlotDir);
          }

          NodeFS.rmSync(regSlotDir, { recursive: true, force: true });
          const regAckPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: regOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(regAckPrev.status, "ready");
          if (regAckPrev.status !== "ready") return;
          assert.strictEqual(regAckPrev.finishDisposition, "checkout-unregistered");
          const regAckApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regAckPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r90-reg-ack"),
          });
          assert.strictEqual(regAckApplied.operation.status, "applied");
          assert.strictEqual(
            regAckApplied.operation.finishDetails?.reason,
            "checkout-unregistered",
          );
          assert.strictEqual(
            (yield* journal.findById(regOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(regPlacementId)));
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, regOpId)));
          assert.strictEqual(mutatingWorkerCalls, 0);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                prepareCopy: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.prepareCopy(...args);
                },
                captureTree: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.captureTree(...args);
                },
                publishCopy: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.publishCopy(...args);
                },
                publishArchive: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.publishArchive(...args);
                },
                verifyArchive: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.verifyArchive(...args);
                },
                observe: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.observe(...args);
                },
                observeEntries: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.observeEntries(...args);
                },
                quarantine: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.quarantine(...args);
                },
                restore: (...args) => {
                  mutatingWorkerCalls += 1;
                  return real.restore(...args);
                },
                dispatch: (job) => {
                  if (job.op !== "listLeftovers") {
                    mutatingWorkerCalls += 1;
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
    "keeps registered-root repair restorable when the thread that asked is moved to a worktree or deleted (R-90 / A.29)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const rootThreadId = ThreadId.make("thread-r90-root");
        const movedWt = fx.createWorktree("r90-moved-wt", ThreadId.make("thread-r90-other"));
        fx.rows.threads.set(rootThreadId, {
          id: rootThreadId,
          projectId: PROJECT_1,
          worktreePath: null,
          deletedAt: null,
        } as OrchestrationV2AppThread);

        let blockDiscard = false;
        const leaf = "r90-root-via-thread";
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", leaf);

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r90-root",
            componentId: "r90-root-skill",
            skillMd: "---\nname: r90-root-skill\ndescription: r90 root\n---\n# r90 root\n",
            supportFiles: [{ path: "payload.txt", bytes: "last-copy-root-bytes\n" }],
          });

          // 1. Thread with no worktree installs a Copy onto the project's registered root.
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: rootThreadId },
            leaf,
            ref,
            requestId: "req-r90-root-inst",
          });

          // 2. Remove fails at discard -> repair-required; clear quarantine so archive is last copy.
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
            requestId: SkillOperationRequestId.make("req-r90-root-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          const opId = remRes.operation.opId;

          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${opId}`), {
            recursive: true,
            force: true,
          });

          // 3. Before thread change: Preview offers ["restore-saved", "acknowledge"].
          const prevBefore = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevBefore.status, "ready");
          if (prevBefore.status !== "ready") return;
          assert.deepStrictEqual(prevBefore.offeredDispositions, ["restore-saved", "acknowledge"]);

          // 4. Thread moves to a worktree: project still registers root -> still offers ["restore-saved", "acknowledge"].
          fx.rows.threads.set(rootThreadId, {
            id: rootThreadId,
            projectId: PROJECT_1,
            worktreePath: movedWt.worktreePath,
            deletedAt: null,
          } as OrchestrationV2AppThread);
          const prevAfterMove = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevAfterMove.status, "ready");
          if (prevAfterMove.status !== "ready") return;
          assert.deepStrictEqual(prevAfterMove.offeredDispositions, [
            "restore-saved",
            "acknowledge",
          ]);

          // 5. Thread is deleted completely: project still registers root -> still offers ["restore-saved", "acknowledge"].
          fx.rows.threads.delete(rootThreadId);
          const prevAfterDelete = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevAfterDelete.status, "ready");
          if (prevAfterDelete.status !== "ready") return;
          assert.deepStrictEqual(prevAfterDelete.offeredDispositions, [
            "restore-saved",
            "acknowledge",
          ]);

          // 6. Also clear .git/info/exclude so Apply exercises BOTH repair steps
          //    (ensure-git-exclude with forRepair + publish-saved-archive) and the repair observer
          //    after the root thread was deleted.
          NodeFS.writeFileSync(fx.path.join(fx.repo, ".git", "info", "exclude"), "", "utf8");
          const prevWithExclude = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "restore-saved",
          });
          assert.strictEqual(prevWithExclude.status, "ready");
          if (prevWithExclude.status !== "ready") return;
          assert.deepStrictEqual(prevWithExclude.steps, [
            "ensure-git-exclude",
            "publish-saved-archive",
          ]);
          const applied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: prevWithExclude.reviewId,
            requestId: SkillOperationRequestId.make("req-r90-root-restore-saved"),
          });
          assert.strictEqual(applied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(opId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(installed.placementId)));
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "payload.txt"), "utf8"),
            "last-copy-root-bytes\n",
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
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "re-checks checkout-unregistered live state in reserve and final commit when a project or worktree thread returns (A.29)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const wt = fx.createWorktree("unreg-live-wt", ThreadId.make("thread-unreg-live-wt"));
        const wtOther = fx.createWorktree(
          "unreg-live-wt-other",
          ThreadId.make("thread-unreg-live-wt-other"),
        );
        const otherRepo = fx.path.join(fx.root, "other-live-repointed-repo");
        initGitRepo(otherRepo);

        let blockDiscard = false;
        let onReserveHook: (() => Effect.Effect<void, SqlError.SqlError>) | null = null;
        let onPrepareAppliedFinishHook: (() => Effect.Effect<void, SqlError.SqlError>) | null =
          null;

        const upsertThreadRow = (
          sql: SqlClient.SqlClient,
          threadId: ThreadId,
          projectId: ProjectId,
          worktreePath: string | null,
          deletedAt: string | null,
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              ${threadId}, ${projectId}, 'wt-thread', 'codex', 'full-access', 'default',
              NULL, ${AT}, ${AT}, NULL, ${deletedAt}, ${JSON.stringify({ worktreePath })}
            )
            ON CONFLICT(thread_id) DO UPDATE SET
              project_id = excluded.project_id,
              deleted_at = excluded.deleted_at,
              payload_json = excluded.payload_json
          `;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const savedProject = fx.rows.projects.get(PROJECT_1)!;
          const savedWtThread = fx.rows.threads.get(wt.threadId)!;
          yield* upsertThreadRow(sql, wt.threadId, PROJECT_1, wt.worktreePath, null);

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-unreg-live",
            componentId: "unreg-live-skill",
            skillMd: "---\nname: unreg-live-skill\ndescription: unreg live\n---\n# live\n",
            supportFiles: [{ path: "payload.txt", bytes: "live-check-bytes\n" }],
          });

          // Create one repair-required op on the registered root and one on the worktree.
          const regInst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "unreg-live-reg",
            ref,
            requestId: "req-unreg-live-reg-inst",
          });
          blockDiscard = true;
          const regRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: regInst.placementId,
          });
          assert.strictEqual(regRemPrev.status, "ready");
          if (regRemPrev.status !== "ready") return;
          const regRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-unreg-live-reg-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(regRemRes.operation.status, "repair-required");
          const regOpId = regRemRes.operation.opId;

          const wtInst = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt.threadId },
            leaf: "unreg-live-wt",
            ref,
            requestId: "req-unreg-live-wt-inst",
          });
          blockDiscard = true;
          const wtRemPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: wtInst.placementId,
          });
          assert.strictEqual(wtRemPrev.status, "ready");
          if (wtRemPrev.status !== "ready") return;
          const wtRemRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wtRemPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-unreg-live-wt-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(wtRemRes.operation.status, "repair-required");
          const wtOpId = wtRemRes.operation.opId;

          const setProjectRoot = (workspaceRoot: string) =>
            Effect.gen(function* () {
              fx.rows.projects.set(PROJECT_1, { ...savedProject, workspaceRoot });
              yield* sql`
                UPDATE projection_projects SET workspace_root = ${workspaceRoot}
                WHERE project_id = ${PROJECT_1}
              `;
            });

          const setWtThreadState = (worktreePath: string | null, deleted: boolean) =>
            Effect.gen(function* () {
              if (deleted) {
                fx.rows.threads.delete(wt.threadId);
                yield* upsertThreadRow(sql, wt.threadId, PROJECT_1, worktreePath, AT);
              } else {
                fx.rows.threads.set(wt.threadId, {
                  ...savedWtThread,
                  worktreePath,
                  deletedAt: null,
                } as OrchestrationV2AppThread);
                yield* upsertThreadRow(sql, wt.threadId, PROJECT_1, worktreePath, null);
              }
            });

          // R-96a: clear operation quarantine slots before testing checkout-unregistered live-checks;
          // saved Undo archives remain intact so restore-saved returns when registration comes back.
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${regOpId}`), {
            recursive: true,
            force: true,
          });
          NodeFS.rmSync(fx.path.join(wt.worktreePath, `.t3-skill-quarantine-${wtOpId}`), {
            recursive: true,
            force: true,
          });

          // Both live callers receive the owner-classified refusal from the same reservation.
          for (const reason of ["changed", "stale-grant"] as const) {
            yield* setProjectRoot(otherRepo);
            const regAckPrev1 = yield* placements.previewCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              opId: regOpId,
              disposition: "acknowledge",
            });
            assert.strictEqual(regAckPrev1.status, "ready");
            if (regAckPrev1.status !== "ready") return;
            assert.strictEqual(regAckPrev1.finishDisposition, "checkout-unregistered");

            const reserveEntered = yield* Deferred.make<void>();
            const resumeReserve = yield* Deferred.make<void>();
            onReserveHook = () =>
              Deferred.succeed(reserveEntered, undefined).pipe(
                Effect.andThen(Deferred.await(resumeReserve)),
                Effect.andThen(reason === "changed" ? setProjectRoot(fx.repo) : Effect.void),
              );
            const apply = placements
              .applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: regAckPrev1.reviewId,
                requestId: SkillOperationRequestId.make(`req-unreg-live-reg-reserve-${reason}`),
                ...(reason === "stale-grant" && {
                  proveLive: Effect.succeed(Effect.succeed(false)),
                }),
              })
              .pipe(Effect.flip);
            const initiator = yield* Effect.forkScoped(apply);
            yield* Deferred.await(reserveEntered);
            const joiner = yield* Effect.forkScoped(apply, { startImmediately: true });
            assert.isUndefined(joiner.pollUnsafe());
            yield* Deferred.succeed(resumeReserve, undefined);
            const first = yield* Fiber.join(initiator);
            const second = yield* Fiber.join(joiner);
            onReserveHook = null;
            assert.strictEqual(first.reason, reason);
            assert.deepStrictEqual(
              { reason: second.reason, guidance: second.guidance },
              { reason, guidance: first.guidance },
            );
            if (reason === "changed") assert.isDefined(first.guidance);
            assert.deepStrictEqual(
              yield* sql`SELECT op_id FROM skill_operations WHERE repairs_op_id = ${regOpId}`,
              [],
            );
          }
          yield* setProjectRoot(fx.repo);
          assert.strictEqual(
            (yield* journal.findById(regOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(regInst.placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, regOpId)));

          // 1b. Reserve live check: worktree thread deleted -> restored between Apply's proof and journal.reserve -> refuses changed!
          yield* setWtThreadState(wt.worktreePath, true);
          const wtAckPrev1 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(wtAckPrev1.status, "ready");
          if (wtAckPrev1.status !== "ready") return;
          assert.strictEqual(wtAckPrev1.finishDisposition, "checkout-unregistered");

          onReserveHook = () => setWtThreadState(wt.worktreePath, false);
          const wtReserveRefused = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: wtAckPrev1.reviewId,
              requestId: SkillOperationRequestId.make("req-unreg-live-wt-reserve"),
            }),
          );
          onReserveHook = null;
          assert.isTrue(Result.isFailure(wtReserveRefused));
          if (Result.isFailure(wtReserveRefused)) {
            assert.strictEqual(wtReserveRefused.failure.reason, "changed");
          }
          assert.strictEqual(
            (yield* journal.findById(wtOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(wtInst.placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, wtOpId)));

          // 2a. Final commit window: project repointed -> restored after record-repair-ack + observer, before durable commit ->
          //     commit rolls back, child settles conflict (not applied, not repair-required), and restore is offered again!
          yield* setProjectRoot(otherRepo);
          const regAckPrev2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: regOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(regAckPrev2.status, "ready");
          if (regAckPrev2.status !== "ready") return;
          onPrepareAppliedFinishHook = () => setProjectRoot(fx.repo);
          const regCommitConflict = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: regAckPrev2.reviewId,
            requestId: SkillOperationRequestId.make("req-unreg-live-reg-commit"),
          });
          onPrepareAppliedFinishHook = null;
          assert.strictEqual(regCommitConflict.operation.status, "conflict");
          assert.strictEqual(
            (yield* journal.findById(regOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(regInst.placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, regOpId)));
          const regRestoreAfterReturn = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: regOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(regRestoreAfterReturn.status, "ready");

          // 2b. Final commit window: worktree thread deleted -> restored right before final durable commit ->
          //     commit rolls back, child settles conflict, placement & archive stay intact, and restore-saved is offered again!
          yield* setWtThreadState(wt.worktreePath, true);
          const wtAckPrev2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(wtAckPrev2.status, "ready");
          if (wtAckPrev2.status !== "ready") return;
          onPrepareAppliedFinishHook = () => setWtThreadState(wt.worktreePath, false);
          const wtCommitConflict = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wtAckPrev2.reviewId,
            requestId: SkillOperationRequestId.make("req-unreg-live-wt-commit"),
          });
          onPrepareAppliedFinishHook = null;
          assert.strictEqual(wtCommitConflict.operation.status, "conflict");
          assert.strictEqual(
            (yield* journal.findById(wtOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(wtInst.placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, wtOpId)));
          const wtRestoreAfterReturn = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(wtRestoreAfterReturn.status, "ready");

          // 3. Positive control: worktree thread actively repointed to wtOther in SQLite stays allowed through reserve & commit.
          yield* setWtThreadState(wtOther.worktreePath, false);
          const wtRepointedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: wtOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(wtRepointedPrev.status, "ready");
          if (wtRepointedPrev.status !== "ready") return;
          assert.strictEqual(wtRepointedPrev.finishDisposition, "checkout-unregistered");
          const wtRepointedApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: wtRepointedPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-unreg-live-wt-repointed-ok"),
          });
          assert.strictEqual(wtRepointedApplied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(wtOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(wtInst.placementId)));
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
              wrapJournal: (real) => ({
                ...real,
                reserve: (reservation, admission) =>
                  Effect.gen(function* () {
                    const hook = onReserveHook;
                    if (hook !== null) {
                      onReserveHook = null;
                      yield* hook();
                    }
                    return yield* real.reserve(reservation, admission);
                  }),
                prepareFinishDetails: (details) =>
                  Effect.gen(function* () {
                    const hook = onPrepareAppliedFinishHook;
                    if (hook !== null) {
                      onPrepareAppliedFinishHook = null;
                      yield* hook().pipe(Effect.orDie);
                    }
                    return yield* real.prepareFinishDetails(details);
                  }),
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "walks row 2 (failed repair child + intact quarantine) -> move back to leaf -> reviewed-before-tree row -> acknowledge keeps ownership (R-92)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let failStep0MarkDoneOnce = false;

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r92-walk",
            componentId: "r92-skill",
            skillMd: "---\nname: r92-skill\ndescription: r92\n---\n# r92\n",
            supportFiles: [{ path: "keep.txt", bytes: "owned-bytes\n" }],
          });
          const installed = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r92-walk-leaf",
            ref,
            requestId: "req-r92-inst",
          });
          const placementBefore = Option.getOrThrow(
            yield* store.findPlacementById(installed.placementId),
          );

          // 1. Remove fails at discard -> parent settles repair-required with intact quarantine + absent leaf.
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
            requestId: SkillOperationRequestId.make("req-r92-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          const parentOpId = remRes.operation.opId;

          // 2. Strip Git exclude block so restore repair starts with step 0 = ensure-git-exclude;
          // fail markStepDone after exclude write so the restore child settles repair-required
          // while the quarantine slot remains 100% intact on disk (real row 2 with intact quarantine!).
          const excludeFile = fx.path.join(fx.repo, ".git", "info", "exclude");
          NodeFS.writeFileSync(excludeFile, "# cleared for row-2 test\n");

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;
          assert.deepStrictEqual(restorePrev.steps, ["ensure-git-exclude", "restore-quarantine"]);

          failStep0MarkDoneOnce = true;
          const childRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: restorePrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r92-child-fail"),
            }),
          );
          failStep0MarkDoneOnce = false;
          // Wait for / verify the failed repair child settled repair-required with intact quarantine still in slot.
          const sql = yield* SqlClient.SqlClient;
          const children = yield* sql<{
            readonly opId: SkillOperationId;
            readonly status: string;
          }>`
            SELECT op_id AS opId, status FROM skill_operations
            WHERE repairs_op_id = ${parentOpId}
            ORDER BY created_at ASC, op_id ASC
          `;
          assert.lengthOf(children, 1);
          assert.strictEqual(children[0]!.status, "repair-required");
          const childOpId = children[0]!.opId;
          // Ensure the failed child returned failure or repair-required outcome cleanly.
          assert.isTrue(
            Result.isFailure(childRes) || childRes.success.operation.status === "repair-required",
          );

          const quarantinePath = fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`);
          const leafPath = fx.path.join(fx.repo, ".agents", "skills", "r92-walk-leaf");
          assert.isTrue(NodeFS.existsSync(quarantinePath));
          assert.isFalse(NodeFS.existsSync(leafPath));

          // 3. Preview at row 2 (failed repair child + intact quarantine): refuses everything and names BOTH paths!
          const row2Ack = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(row2Ack.status, "refused");
          if (row2Ack.status === "refused") {
            assert.strictEqual(row2Ack.reason, "repair-manual-clear");
            assert.deepStrictEqual(row2Ack.offeredDispositions, []);
            assert.include(row2Ack.guidance, "reviewed-before-tree");
            assert.include(row2Ack.guidance, "keeps ownership");
            assert.include(row2Ack.guidance, "acknowledgement");
          }
          const row2Restore = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(row2Restore.status, "refused");
          if (row2Restore.status === "refused") {
            assert.strictEqual(row2Restore.reason, "target-conflict");
            assert.include(row2Restore.guidance, "reviewed-before-tree");
            assert.include(row2Restore.guidance, "keeps ownership");
          }

          // 4. Follow the guidance: move the intact quarantine back to the original skill leaf.
          NodeFS.renameSync(quarantinePath, leafPath);

          // 5. Next Preview reaches row 4 (reviewed-before-tree) and offers acknowledge keeping ownership!
          const row4Prev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(row4Prev.status, "ready");
          if (row4Prev.status !== "ready") return;
          assert.deepStrictEqual(row4Prev.offeredDispositions, ["acknowledge"]);
          assert.strictEqual(row4Prev.priorRepairId, childOpId);
          assert.strictEqual(row4Prev.finishDisposition, "resolved");
          assert.strictEqual(row4Prev.disclosures.reconciledLeafState, "before-tree");
          assert.isFalse(row4Prev.disclosures.releasesOwnership);
          assert.strictEqual(remPrev.classification, "unchanged");
          const reviewedImage = remPrev.wirePreview.targets[0]!.before;
          assert.strictEqual(reviewedImage.treeFingerprint, remPrev.beforeTree.descriptorDigest);
          assert.deepStrictEqual(row4Prev.wirePreview.targets[0]!.before, reviewedImage);
          assert.deepStrictEqual(row4Prev.wirePreview.targets[0]!.after, reviewedImage);

          // 6. Apply acknowledge: retires parent + failed child, keeps placement ownership, preserves skill files!
          const row4Applied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: row4Prev.reviewId,
            requestId: SkillOperationRequestId.make("req-r92-row4-ack"),
          });
          assert.strictEqual(row4Applied.operation.status, "applied");
          assert.strictEqual(row4Applied.operation.finishDetails?.reason, "resolved");
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "retired",
          );
          assert.strictEqual(
            (yield* journal.findById(childOpId, { includePaths: false }))?.status,
            "retired",
          );
          const placementAfter = Option.getOrThrow(
            yield* store.findPlacementById(installed.placementId),
          );
          assert.strictEqual(placementAfter.placement.placementId, installed.placementId);
          assert.strictEqual(
            placementAfter.placement.rowVersion,
            placementBefore.placement.rowVersion + 1,
          );
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "keep.txt"), "utf8"),
            "owned-bytes\n",
          );
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, parentOpId)));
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
              wrapJournal: (real) => ({
                ...real,
                markStepDone: (opId, ordinal, receipt) => {
                  if (failStep0MarkDoneOnce && ordinal === 0) {
                    failStep0MarkDoneOnce = false;
                    return Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.UnknownError({
                          cause: new Error("simulated crash after exclude write before marker"),
                        }),
                      }),
                    );
                  }
                  return real.markStepDone(opId, ordinal, receipt);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );
});

describe("skillOperationRepair — Repair cuts with real worker and journal restart", () => {
  const simulatedCrashSqlError = (label: string) =>
    new SqlError.SqlError({
      reason: new SqlError.UnknownError({ cause: new Error(label) }),
    });

  const verifyPostPublishArchiveAcknowledge = (input: {
    readonly parentOpId: SkillOperationId;
    readonly repairOpId: SkillOperationId;
    readonly placementId: SkillPlacementId;
    readonly leafPath: string;
    readonly checkFilePath: string;
    readonly expectedBytes: string;
    readonly applyRequestId: string;
  }) =>
    Effect.gen(function* () {
      const journal = yield* Journal.SkillOperationJournal;
      const store = yield* SkillPlacementStore;
      const placements = yield* SkillPlacements;

      const recordedIdentity = Option.getOrThrow(yield* store.findPlacementById(input.placementId))
        .realizations[0]?.entryIdentity;
      assert.isNotNull(recordedIdentity);
      if (recordedIdentity === null || recordedIdentity === undefined) return;
      const publishedIdentity = yield* directoryIdentity(input.leafPath);
      if (publishedIdentity.birthtimeNs !== undefined)
        assert.isDefined(recordedIdentity.birthtimeNs);
      const legacyReuse = reusedInodeWithUnknownBirthTime(recordedIdentity, publishedIdentity);

      const nextPrev = yield* placements.previewCopyRepair({
        session: SESSION,
        environmentId: ENV_ID,
        opId: input.parentOpId,
        disposition: "acknowledge",
      });
      assert.strictEqual(nextPrev.status, "ready");
      if (nextPrev.status !== "ready") return;
      assert.deepStrictEqual(nextPrev.offeredDispositions, ["acknowledge"]);
      assert.strictEqual(nextPrev.priorRepairId, input.repairOpId);
      if (legacyReuse) {
        assert.isFalse(nextPrev.disclosures.unadoptedLeafPreserved);
        assert.isFalse(nextPrev.disclosures.releasesOwnership);
        assert.strictEqual(nextPrev.disclosures.reconciledLeafState, "before-tree");
      } else {
        assert.isTrue(nextPrev.disclosures.unadoptedLeafPreserved);
        assert.isTrue(nextPrev.disclosures.releasesOwnership);
        assert.strictEqual(nextPrev.disclosures.reconciledLeafState, "unadopted-occupant");
      }

      const applied = yield* placements.applyCopyRepair({
        session: SESSION,
        environmentId: ENV_ID,
        reviewId: nextPrev.reviewId,
        requestId: SkillOperationRequestId.make(input.applyRequestId),
      });
      assert.strictEqual(applied.operation.status, "applied");
      assert.strictEqual(
        (yield* journal.findById(input.parentOpId, { includePaths: false }))?.status,
        "retired",
      );
      assert.strictEqual(
        (yield* journal.findById(input.repairOpId, { includePaths: false }))?.status,
        "retired",
      );
      const placementAfter = yield* store.findPlacementById(input.placementId);
      if (legacyReuse) {
        assert.isTrue(Option.isSome(placementAfter));
      } else {
        assert.isTrue(Option.isNone(placementAfter));
      }
      assert.strictEqual(NodeFS.readFileSync(input.checkFilePath, "utf8"), input.expectedBytes);
    });

  it.live(
    "restore: cut before native restore effect + journal restart settles conflict and next Preview offers restore",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutBeforeRestore = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        // Phase 1: create intact-quarantine repair-required parent, then pause & crash repair before worker.restore.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-r1",
            componentId: "cut-r1",
            skillMd: "---\nname: cut-r1\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-r1\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-restore-before",
            ref,
            requestId: "req-cut-r1-inst",
          });
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-r1-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          parentOpId = remRes.operation.opId;

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;

          cutBeforeRestore = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: restorePrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-r1-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);

          // While paused at the worker barrier before native restore: child is pending, quarantine still intact.
          const pendingChildren = yield* sql<{ readonly opId: SkillOperationId }>`
            SELECT op_id AS opId FROM skill_operations
            WHERE repairs_op_id = ${parentOpId} AND status = 'pending'
          `;
          assert.lengthOf(pendingChildren, 1);
          repairOpId = pendingChildren[0]!.opId;
          assert.isTrue(
            NodeFS.existsSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`)),
          );
          assert.isFalse(
            NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "cut-restore-before")),
          );

          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
                restore: (...args) => {
                  if (cutBeforeRestore) {
                    cutBeforeRestore = false;
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" })),
                      ),
                    );
                  }
                  return real.restore(...args);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal + worker restart -> startup settles conflict; next Preview offers restore.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "conflict",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["restore"]);
          }
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restore: cut after native restore effect before marker + journal restart settles repair-required and next Preview offers single acknowledge keeping ownership",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutAfterRestore = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-r2",
            componentId: "cut-r2",
            skillMd: "---\nname: cut-r2\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-r2\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-restore-after",
            ref,
            requestId: "req-cut-r2-inst",
          });
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-r2-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;

          cutAfterRestore = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: restorePrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-r2-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);

          // Native restore already moved quarantine back to leaf, while step 0 is still unmarked (pending).
          const pendingChildren = yield* sql<{ readonly opId: SkillOperationId }>`
            SELECT op_id AS opId FROM skill_operations
            WHERE repairs_op_id = ${parentOpId} AND status = 'pending'
          `;
          assert.lengthOf(pendingChildren, 1);
          repairOpId = pendingChildren[0]!.opId;
          assert.isTrue(
            NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "cut-restore-after")),
          );
          assert.isFalse(
            NodeFS.existsSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`)),
          );

          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
                restore: (...args) => {
                  if (cutAfterRestore) {
                    cutAfterRestore = false;
                    return real.restore(...args).pipe(
                      Effect.andThen(Deferred.succeed(reachedCut, undefined)),
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" })),
                      ),
                    );
                  }
                  return real.restore(...args);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal restart -> startup settles repair-required (never applied);
        // next Preview offers single acknowledge (reviewed-before-tree row, keeping ownership).
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["acknowledge"]);
            assert.strictEqual(nextPrev.priorRepairId, repairOpId);
            assert.strictEqual(nextPrev.disclosures.reconciledLeafState, "before-tree");
            assert.isFalse(nextPrev.disclosures.releasesOwnership);
          }
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restore: cut across final commit + journal restart settles repair-required and next Preview offers single acknowledge keeping ownership",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutFinalCommit = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-r3",
            componentId: "cut-r3",
            skillMd: "---\nname: cut-r3\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-r3\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-restore-commit",
            ref,
            requestId: "req-cut-r3-inst",
          });
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-r3-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;

          const restorePrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore",
          });
          assert.strictEqual(restorePrev.status, "ready");
          if (restorePrev.status !== "ready") return;

          cutFinalCommit = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: restorePrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-r3-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);
          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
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
              wrapJournal: (real) => ({
                ...real,
                finishRepair: (...args) => {
                  if (cutFinalCommit) {
                    cutFinalCommit = false;
                    repairOpId = args[0];
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(simulatedCrashSqlError("simulated crash across final commit")),
                      ),
                    );
                  }
                  return real.finishRepair(...args);
                },
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal restart -> startup settles repair-required; next Preview offers single acknowledge.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["acknowledge"]);
            assert.strictEqual(nextPrev.priorRepairId, repairOpId);
            assert.strictEqual(nextPrev.disclosures.reconciledLeafState, "before-tree");
            assert.isFalse(nextPrev.disclosures.releasesOwnership);
          }
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restore-saved: cut before native publishArchive effect + journal restart settles conflict and next Preview offers restore-saved and acknowledge",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutBeforePublish = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-s1",
            componentId: "cut-s1",
            skillMd: "---\nname: cut-s1\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-s1\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-saved-before",
            ref,
            requestId: "req-cut-s1-inst",
          });
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-s1-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`), {
            recursive: true,
            force: true,
          });

          const savedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedPrev.status, "ready");
          if (savedPrev.status !== "ready") return;

          cutBeforePublish = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: savedPrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-s1-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);

          const pendingChildren = yield* sql<{ readonly opId: SkillOperationId }>`
            SELECT op_id AS opId FROM skill_operations
            WHERE repairs_op_id = ${parentOpId} AND status = 'pending'
          `;
          assert.lengthOf(pendingChildren, 1);
          repairOpId = pendingChildren[0]!.opId;
          assert.isFalse(
            NodeFS.existsSync(fx.path.join(fx.repo, ".agents", "skills", "cut-saved-before")),
          );

          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
                publishArchive: (...args) => {
                  if (cutBeforePublish) {
                    cutBeforePublish = false;
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" })),
                      ),
                    );
                  }
                  return real.publishArchive(...args);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal restart -> startup settles conflict; next Preview offers restore-saved + acknowledge.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "conflict",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["restore-saved", "acknowledge"]);
          }
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restore-saved: real child process exit after native publishArchive before marker + journal restart settles repair-required and next Preview offers single acknowledge preserving published occupant",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const executable = yield* HostProcess.ExecutablePath;
        const workerMainUrl = NodeURL.pathToFileURL(
          new URL("./skillMutationWorkerMain.ts", import.meta.url).pathname,
        ).href;
        const treeNativeUrl = NodeURL.pathToFileURL(
          new URL("./skillTreeNative.ts", import.meta.url).pathname,
        ).href;
        const fx = yield* createRepairFixture();
        const markerFlag = fx.path.join(fx.root, "exit-after-publish-archive.flag");

        let blockDiscard = false;
        let sawPublishExit = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        let placementId!: SkillPlacementId;
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", "cut-saved-exit");

        // Phase 1: real child worker exits with code 42 right after native rename publishes archive to leaf.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-s2",
            componentId: "cut-s2",
            skillMd: "---\nname: cut-s2\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "published.txt", bytes: "real-published-bytes\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-saved-exit",
            ref,
            requestId: "req-cut-s2-inst",
          });
          placementId = inst.placementId;
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-s2-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`), {
            recursive: true,
            force: true,
          });

          const savedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedPrev.status, "ready");
          if (savedPrev.status !== "ready") return;

          NodeFS.writeFileSync(markerFlag, "armed");
          const applyRes = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: savedPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-cut-s2-apply"),
            }),
          );
          NodeFS.rmSync(markerFlag, { force: true });
          assert.isTrue(sawPublishExit);
          assert.isTrue(Result.isFailure(applyRes));

          const pendingChildren = yield* sql<{ readonly opId: SkillOperationId }>`
            SELECT op_id AS opId FROM skill_operations
            WHERE repairs_op_id = ${parentOpId} AND status = 'pending'
          `;
          assert.lengthOf(pendingChildren, 1);
          repairOpId = pendingChildren[0]!.opId;
          // The real child process published the archive into leafPath BEFORE exiting!
          assert.strictEqual(
            NodeFS.readFileSync(fx.path.join(leafPath, "published.txt"), "utf8"),
            "real-published-bytes\n",
          );
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              workerConfig: {
                onEvent: (event) => {
                  if (event.type === "exit" && event.code === 42) {
                    sawPublishExit = true;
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
        rename: (fromFd, fromName, toFd, toName, mode) => {
          library.native.rename(fromFd, fromName, toFd, toName, mode);
          if (fs.existsSync(${JSON.stringify(markerFlag)}) && fromName.startsWith(".t3-skill-stage-")) {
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
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) =>
                  blockDiscard && job.op === "discard"
                    ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "worker-lost" }))
                    : real.dispatch(job),
              }),
              wrapJournal: (real) => ({
                ...real,
                finish: (...args) =>
                  sawPublishExit
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal + worker restart -> startup settles repair-required;
        // next Preview offers single acknowledge (row 6 if new inode, or row 4 if ext4 reused inode).
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          yield* verifyPostPublishArchiveAcknowledge({
            parentOpId,
            repairOpId,
            placementId,
            leafPath,
            checkFilePath: fx.path.join(leafPath, "published.txt"),
            expectedBytes: "real-published-bytes\n",
            applyRequestId: "req-cut-s2-ack",
          });
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "restore-saved: cut across final commit + journal restart settles repair-required and next Preview offers single acknowledge preserving published occupant",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutFinalCommit = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        let placementId!: SkillPlacementId;
        const leafPath = fx.path.join(fx.repo, ".agents", "skills", "cut-saved-commit");
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-s3",
            componentId: "cut-s3",
            skillMd: "---\nname: cut-s3\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-s3\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-saved-commit",
            ref,
            requestId: "req-cut-s3-inst",
          });
          placementId = inst.placementId;
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-s3-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`), {
            recursive: true,
            force: true,
          });

          const savedPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "restore-saved",
          });
          assert.strictEqual(savedPrev.status, "ready");
          if (savedPrev.status !== "ready") return;

          cutFinalCommit = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: savedPrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-s3-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);
          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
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
              wrapJournal: (real) => ({
                ...real,
                finishRepair: (...args) => {
                  if (cutFinalCommit) {
                    cutFinalCommit = false;
                    repairOpId = args[0];
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(simulatedCrashSqlError("simulated crash across final commit")),
                      ),
                    );
                  }
                  return real.finishRepair(...args);
                },
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // After restart, Preview offers Acknowledge. A different inode or birth time selects row 6.
        // A reused inode with either birth time unknown selects row 4.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );

          yield* verifyPostPublishArchiveAcknowledge({
            parentOpId,
            repairOpId,
            placementId,
            leafPath,
            checkFilePath: fx.path.join(leafPath, "f.txt"),
            expectedBytes: "cut-s3\n",
            applyRequestId: "req-cut-s3-ack",
          });
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "acknowledge (present): cut across final commit + journal restart settles conflict and next Preview still offers restore-saved and acknowledge",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture();
        let blockDiscard = false;
        let cutFinalCommit = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        let placementId!: SkillPlacementId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-a1",
            componentId: "cut-a1",
            skillMd: "---\nname: cut-a1\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-a1\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "cut-ack-present",
            ref,
            requestId: "req-cut-a1-inst",
          });
          placementId = inst.placementId;
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-a1-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;
          NodeFS.rmSync(fx.path.join(fx.repo, `.t3-skill-quarantine-${parentOpId}`), {
            recursive: true,
            force: true,
          });

          const ackPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPrev.status, "ready");
          if (ackPrev.status !== "ready") return;

          cutFinalCommit = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: ackPrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-a1-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);
          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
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
              wrapJournal: (real) => ({
                ...real,
                finishRepair: (...args) => {
                  if (cutFinalCommit) {
                    cutFinalCommit = false;
                    repairOpId = args[0];
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(simulatedCrashSqlError("simulated crash across final commit")),
                      ),
                    );
                  }
                  return real.finishRepair(...args);
                },
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal restart -> commit rolled back cleanly, zero disk writes,
        // startup settles conflict; placement & archive stay intact; next Preview offers row 13.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "conflict",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, parentOpId, "0.bin")));

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["restore-saved", "acknowledge"]);
          }
        }).pipe(Effect.provide(fx.buildRuntimeLayer()));
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "acknowledge (verified-gone): cut across final commit + journal restart settles conflict with zero worker calls and next Preview offers checkout-gone acknowledge",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const wt = fx.createWorktree("cut-gone-ack", ThreadId.make("thread-cut-gone-ack"));
        let blockDiscard = false;
        let cutFinalCommit = false;
        let blockFinish = false;
        let parentOpId!: SkillOperationId;
        let repairOpId!: SkillOperationId;
        let placementId!: SkillPlacementId;
        const reachedCut = yield* Deferred.make<void>();
        const releaseCut = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-cut-a2",
            componentId: "cut-a2",
            skillMd: "---\nname: cut-a2\ndescription: cut\n---\n# cut\n",
            supportFiles: [{ path: "f.txt", bytes: "cut-a2\n" }],
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "checkout", projectId: PROJECT_1, threadId: wt.threadId },
            leaf: "cut-ack-gone",
            ref,
            requestId: "req-cut-a2-inst",
          });
          placementId = inst.placementId;
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId: inst.placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-cut-a2-rem"),
          });
          blockDiscard = false;
          parentOpId = remRes.operation.opId;

          // Delete worktree so checkout is verified-gone.
          NodeFS.rmSync(wt.worktreePath, { recursive: true, force: true });

          const ackPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ackPrev.status, "ready");
          if (ackPrev.status !== "ready") return;
          assert.strictEqual(ackPrev.finishDisposition, "checkout-gone");

          cutFinalCommit = true;
          const fiber = yield* Effect.forkChild(
            Effect.result(
              placements.applyCopyRepair({
                session: SESSION,
                environmentId: ENV_ID,
                reviewId: ackPrev.reviewId,
                requestId: SkillOperationRequestId.make("req-cut-a2-apply"),
              }),
            ),
          );
          yield* Deferred.await(reachedCut);
          yield* Deferred.succeed(releaseCut, undefined);
          const applyRes = yield* Fiber.join(fiber);
          assert.isTrue(Result.isFailure(applyRes));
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
              wrapJournal: (real) => ({
                ...real,
                finishRepair: (...args) => {
                  if (cutFinalCommit) {
                    cutFinalCommit = false;
                    repairOpId = args[0];
                    return Deferred.succeed(reachedCut, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCut)),
                      Effect.andThen(
                        Effect.sync(() => {
                          blockFinish = true;
                        }),
                      ),
                      Effect.andThen(
                        Effect.fail(simulatedCrashSqlError("simulated crash across final commit")),
                      ),
                    );
                  }
                  return real.finishRepair(...args);
                },
                finish: (...args) =>
                  blockFinish
                    ? Effect.fail(simulatedCrashSqlError("simulated crash before settlement"))
                    : real.finish(...args),
              }),
            }),
          ),
        );

        // Phase 2: fresh journal restart with counting worker -> ZERO worker calls on startup recovery + next Preview!
        let workerCalls = 0;
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          const placements = yield* SkillPlacements;

          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "pending",
          );
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          assert.strictEqual(
            (yield* journal.findById(repairOpId, { includePaths: false }))?.status,
            "conflict",
          );
          assert.strictEqual(
            (yield* journal.findById(parentOpId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(Option.isSome(yield* store.findPlacementById(placementId)));
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, parentOpId, "0.bin")));

          const nextPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId: parentOpId,
            disposition: "acknowledge",
          });
          assert.strictEqual(nextPrev.status, "ready");
          if (nextPrev.status === "ready") {
            assert.strictEqual(nextPrev.finishDisposition, "checkout-gone");
            assert.deepStrictEqual(nextPrev.offeredDispositions, ["acknowledge"]);
          }
          assert.strictEqual(workerCalls, 0);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                prepareCopy: (...args) => {
                  workerCalls += 1;
                  return real.prepareCopy(...args);
                },
                captureTree: (...args) => {
                  workerCalls += 1;
                  return real.captureTree(...args);
                },
                publishCopy: (...args) => {
                  workerCalls += 1;
                  return real.publishCopy(...args);
                },
                publishArchive: (...args) => {
                  workerCalls += 1;
                  return real.publishArchive(...args);
                },
                verifyArchive: (...args) => {
                  workerCalls += 1;
                  return real.verifyArchive(...args);
                },
                observe: (...args) => {
                  workerCalls += 1;
                  return real.observe(...args);
                },
                observeEntries: (...args) => {
                  workerCalls += 1;
                  return real.observeEntries(...args);
                },
                quarantine: (...args) => {
                  workerCalls += 1;
                  return real.quarantine(...args);
                },
                restore: (...args) => {
                  workerCalls += 1;
                  return real.restore(...args);
                },
                dispatch: (...args) => {
                  workerCalls += 1;
                  return real.dispatch(...args);
                },
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "refuses checkout-unregistered finish while operation slots remain or observation fails, on native and unsupported hosts, and succeeds once cleared (R-96a)",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const hostArch = yield* HostProcess.Architecture;
        if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
          return;
        }
        const fx = yield* createRepairFixture({ separateStateBase: true });
        const otherRepo = fx.path.join(fx.root, "r96a-other-repo");
        NodeFS.mkdirSync(otherRepo, { recursive: true });

        let blockDiscard = false;
        let opId = "" as SkillOperationId;
        let placementId = "" as SkillPlacementId;
        let quarantineSlot = "";
        let stageSlot = "";
        let swapSlot = "";

        // Phase 1: create a real repair-required Remove with an intact quarantine slot.
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          const ref = yield* fx.importSkillPackage({
            packageId: "pkg-r96a-repair",
            componentId: "r96a-skill",
            skillMd: "---\nname: r96a-skill\ndescription: r96a\n---\n# original\n",
          });
          const inst = yield* fx.installSkillCopy({
            destination: { kind: "registered", projectId: PROJECT_1 },
            leaf: "r96a-leaf",
            ref,
            requestId: "req-r96a-inst",
          });
          placementId = inst.placementId;
          blockDiscard = true;
          const remPrev = yield* placements.previewCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            placementId,
          });
          assert.strictEqual(remPrev.status, "ready");
          if (remPrev.status !== "ready") return;
          const remRes = yield* placements.applyCopyRemove({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: remPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-rem"),
          });
          blockDiscard = false;
          assert.strictEqual(remRes.operation.status, "repair-required");
          opId = remRes.operation.opId;
          quarantineSlot = fx.path.join(fx.repo, `.t3-skill-quarantine-${opId}`);
          stageSlot = fx.path.join(fx.repo, `.t3-skill-stage-${opId}`);
          swapSlot = fx.path.join(fx.repo, ".agents", "skills", `.t3-skill-swap-${opId}`);
          assert.isTrue(NodeFS.existsSync(quarantineSlot));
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
            }),
          ),
        );

        // Repoint the project so the recorded boundary is present-unregistered.
        fx.rows.projects.set(PROJECT_1, {
          ...fx.rows.projects.get(PROJECT_1)!,
          workspaceRoot: otherRepo,
        });

        // 0. Unsupported host (ia32): previewCopyRepair refuses (never lets checkout-unregistered through)
        //    and the shared observer (observeBoundarySlots) finds quarantineSlot via no-follow listing with 0 worker calls.
        let ia32WorkerCalls = 0;
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const worker = yield* Worker.SkillMutationWorker;
          yield* sql`UPDATE projection_projects SET workspace_root = ${otherRepo} WHERE project_id = ${PROJECT_1}`;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
          ia32WorkerCalls = 0;
          const ia32Refused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(ia32Refused.status, "refused");
          if (ia32Refused.status === "refused") {
            assert.strictEqual(ia32Refused.reason, "unsupported-platform");
          }
          const stat = yield* fs.lstat(fx.repo);
          const obs = yield* observeBoundarySlots({
            boundary: {
              path: fx.repo,
              identity: { dev: stat.dev, ino: Option.getOrThrow(stat.ino) },
            },
            fs,
            path: fx.path,
            hostPlatform: yield* HostProcess.Platform,
            hostArchitecture: "ia32",
            worker,
          });
          assert.strictEqual(obs.kind, "ok");
          if (obs.kind === "ok") {
            assert.include(
              obs.slots.map((slot) => slot.path),
              quarantineSlot,
            );
          }
          assert.strictEqual(ia32WorkerCalls, 0);
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              architecture: "ia32",
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) => {
                  ia32WorkerCalls += 1;
                  return real.dispatch(job);
                },
              }),
            }),
          ),
        );

        let failLeftovers = false;
        let recreateSlotBeforeAckStep = false;
        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;
          const placements = yield* SkillPlacements;
          const journal = yield* Journal.SkillOperationJournal;
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE projection_projects SET workspace_root = ${otherRepo} WHERE project_id = ${PROJECT_1}`;
          assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

          // 1. Quarantine slot present -> refused naming exact quarantine path; claim and Undo stay.
          const qRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(qRefused.status, "refused");
          if (qRefused.status === "refused") {
            assert.strictEqual(qRefused.reason, "repair-manual-clear");
            assert.include(qRefused.guidance, quarantineSlot);
          }
          if (qRefused.status !== "refused" || !qRefused.wirePreview)
            return assert.fail("Expected a checked manual-clear refusal");
          assert.strictEqual(
            qRefused.wirePreview.correctiveAction,
            COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE,
          );
          assert.isAbove(qRefused.wirePreview.targets.length, 0);
          const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(ENV_ID),
          });
          const facade = PlacementOperations.layer.pipe(
            Layer.provideMerge(Sessions.layer.pipe(Layer.provide(Secrets.layer))),
            Layer.provide(identity),
            Layer.provide(Layer.mock(Setup.SkillSetup)({})),
          );
          for (const oversized of [false, true]) {
            const owner = oversized
              ? Layer.succeed(SkillPlacements, {
                  ...placements,
                  previewCopyRepair: () =>
                    Effect.succeed({
                      ...qRefused,
                      wirePreview: refusedRepairSlots(
                        qRefused.wirePreview!.action,
                        qRefused.wirePreview!.targets[0]!.targetIdentity,
                        ["/checkout/" + "é".repeat(2200)],
                      ),
                    }),
                })
              : Layer.succeed(SkillPlacements, placements);
            yield* Effect.gen(function* () {
              const api = yield* PlacementOperations.SkillPlacementOperations;
              const sessions = yield* Sessions.SessionStore;
              const { token: _token, ...row } = yield* sessions.issue({
                subject: "repair-reader",
                scopes: SESSION.scopes,
              });
              const result = yield* api.previewUndo(
                { ...row, subject: "repair-reader" },
                {
                  opId,
                  operationClass: "filesystem",
                  purpose: "repair",
                  disposition: "acknowledge",
                },
              );
              if (result.kind !== "refused") return assert.fail("Expected a manual-clear refusal");
              assert.strictEqual(result.reason, "repair-manual-clear");
              assert.deepEqual(result.targets, oversized ? [] : qRefused.wirePreview!.targets);
              assert.strictEqual(result.correctiveAction, COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE);
            }).pipe(Effect.provide(facade.pipe(Layer.provide(owner))));
          }
          assert.strictEqual(
            (yield* journal.findById(opId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, opId)));

          // 2. Replace quarantine with stage slot -> refused naming stage path.
          NodeFS.rmSync(quarantineSlot, { recursive: true, force: true });
          NodeFS.mkdirSync(stageSlot, { recursive: true });
          const stRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(stRefused.status, "refused");
          if (stRefused.status === "refused") {
            assert.strictEqual(stRefused.reason, "repair-manual-clear");
            assert.include(stRefused.guidance, stageSlot);
          }

          // 3. Replace stage with swap slot -> refused naming swap path.
          NodeFS.rmSync(stageSlot, { recursive: true, force: true });
          NodeFS.mkdirSync(swapSlot, { recursive: true });
          const swRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(swRefused.status, "refused");
          if (swRefused.status === "refused") {
            assert.strictEqual(swRefused.reason, "repair-manual-clear");
            assert.include(swRefused.guidance, swapSlot);
          }

          // 4. Observation failure -> refused (never treated as none), even when slots are cleared.
          NodeFS.rmSync(swapSlot, { recursive: true, force: true });
          failLeftovers = true;
          const obsRefused = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          failLeftovers = false;
          assert.strictEqual(obsRefused.status, "refused");
          if (obsRefused.status === "refused") {
            assert.strictEqual(obsRefused.reason, "unreadable");
          }

          // 5. Preview succeeds when cleared, but if slot reappears before Apply seal -> refused naming path!
          const readyPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(readyPrev.status, "ready");
          if (readyPrev.status !== "ready") return;
          assert.strictEqual(readyPrev.finishDisposition, "checkout-unregistered");

          NodeFS.mkdirSync(quarantineSlot, { recursive: true });
          const sealRefused = yield* Effect.result(
            placements.applyCopyRepair({
              session: SESSION,
              environmentId: ENV_ID,
              reviewId: readyPrev.reviewId,
              requestId: SkillOperationRequestId.make("req-r96a-seal-blocked"),
            }),
          );
          assert.isTrue(Result.isFailure(sealRefused));
          if (Result.isFailure(sealRefused)) {
            assert.strictEqual(sealRefused.failure.reason, "repair-manual-clear");
            assert.include(sealRefused.failure.guidance ?? "", quarantineSlot);
          }
          assert.strictEqual(
            (yield* journal.findById(opId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, opId)));

          // 6. Mid-apply reappearance (after seal, before step 0 completes) -> settles conflict, parent stays repair-required.
          NodeFS.rmSync(quarantineSlot, { recursive: true, force: true });
          const readyPrev2 = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(readyPrev2.status, "ready");
          if (readyPrev2.status !== "ready") return;
          recreateSlotBeforeAckStep = true;
          const midConflict = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: readyPrev2.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-mid-conflict"),
          });
          recreateSlotBeforeAckStep = false;
          assert.strictEqual(midConflict.operation.status, "conflict");
          assert.strictEqual(
            (yield* journal.findById(opId, { includePaths: false }))?.status,
            "repair-required",
          );
          assert.isTrue(NodeFS.existsSync(fx.path.join(fx.undoRoot, opId)));

          // 7. Clear the slot -> acknowledge succeeds, retires op, removes claims, placement, and Undo.
          NodeFS.rmSync(quarantineSlot, { recursive: true, force: true });
          const finalPrev = yield* placements.previewCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            opId,
            disposition: "acknowledge",
          });
          assert.strictEqual(finalPrev.status, "ready");
          if (finalPrev.status !== "ready") return;
          const finalApplied = yield* placements.applyCopyRepair({
            session: SESSION,
            environmentId: ENV_ID,
            reviewId: finalPrev.reviewId,
            requestId: SkillOperationRequestId.make("req-r96a-final-ack"),
          });
          assert.strictEqual(finalApplied.operation.status, "applied");
          assert.strictEqual(
            (yield* journal.findById(opId, { includePaths: false }))?.status,
            "retired",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
          assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, opId)));
        }).pipe(
          Effect.provide(
            fx.buildRuntimeLayer({
              wrapWorker: (real) => ({
                ...real,
                dispatch: (job) => {
                  if (failLeftovers && job.op === "listLeftovers") {
                    return Effect.fail(
                      new Worker.SkillMutationWorkerError({ reason: "worker-lost" }),
                    );
                  }
                  return real.dispatch(job);
                },
              }),
              wrapJournal: (real) => ({
                ...real,
                reserve: (reservation, admission) =>
                  real.reserve(reservation, admission).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (recreateSlotBeforeAckStep) {
                          recreateSlotBeforeAckStep = false;
                          NodeFS.mkdirSync(quarantineSlot, { recursive: true });
                        }
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live("R-96d: a slot returning after the last observation is released with the checkout", () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      const hostArch = yield* HostProcess.Architecture;
      if (!isSupportedWorkerHost(hostPlatform, hostArch)) {
        return;
      }
      const fx = yield* createRepairFixture({ separateStateBase: true });
      const otherRepo = fx.path.join(fx.root, "r96d-other-repo");
      const parkedQuarantine = fx.path.join(fx.root, "r96d-parked-quarantine");
      NodeFS.mkdirSync(otherRepo, { recursive: true });

      const expectedSentence =
        "After this acknowledgement, T3 no longer protects this checkout: if a .t3-skill-* folder is moved back into it later, storage cleanup may delete that folder together with the worktree that contains it, so keep anything you want from it somewhere else first.";

      let blockDiscard = false;
      let opId = "" as SkillOperationId;
      let placementId = "" as SkillPlacementId;
      let quarantineSlot = "";

      // Phase 1: create a real repair-required Copy remove with an edited intact quarantine slot.
      yield* Effect.gen(function* () {
        const startup = yield* Startup.SkillOperationStartup;
        const placements = yield* SkillPlacements;
        assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");
        const ref = yield* fx.importSkillPackage({
          packageId: "pkg-r96d-repair",
          componentId: "r96d-skill",
          skillMd: "---\nname: r96d-skill\ndescription: r96d\n---\n# original\n",
        });
        const inst = yield* fx.installSkillCopy({
          destination: { kind: "registered", projectId: PROJECT_1 },
          leaf: "r96d-leaf",
          ref,
          requestId: "req-r96d-inst",
        });
        placementId = inst.placementId;
        NodeFS.writeFileSync(
          fx.path.join(fx.repo, ".agents", "skills", "r96d-leaf", "local-note.txt"),
          "local-edit-before-remove\n",
          "utf8",
        );

        blockDiscard = true;
        const remPrev = yield* placements.previewCopyRemove({
          session: SESSION,
          environmentId: ENV_ID,
          placementId,
          overwriteEdited: true,
        });
        assert.strictEqual(remPrev.status, "ready");
        if (remPrev.status !== "ready") return;
        const remRes = yield* placements.applyCopyRemove({
          session: SESSION,
          environmentId: ENV_ID,
          reviewId: remPrev.reviewId,
          requestId: SkillOperationRequestId.make("req-r96d-rem"),
        });
        blockDiscard = false;
        assert.strictEqual(remRes.operation.status, "repair-required");
        opId = remRes.operation.opId;
        quarantineSlot = fx.path.join(fx.repo, `.t3-skill-quarantine-${opId}`);
        assert.isTrue(NodeFS.existsSync(quarantineSlot));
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
          }),
        ),
      );

      // Phase 2: repoint project so fx.repo is present-unregistered, move quarantine aside,
      // confirm Preview discloses post-acknowledgement release, then return quarantine after
      // Apply's second (last) listLeftovers observation and before journal.markStepDone.
      fx.rows.projects.set(PROJECT_1, {
        ...fx.rows.projects.get(PROJECT_1)!,
        workspaceRoot: otherRepo,
      });
      NodeFS.renameSync(quarantineSlot, parkedQuarantine);

      let countingApplyObservations = false;
      let applyObservations = 0;
      let returnedSlotBeforeCommit = false;

      yield* Effect.gen(function* () {
        const startup = yield* Startup.SkillOperationStartup;
        const placements = yield* SkillPlacements;
        const journal = yield* Journal.SkillOperationJournal;
        const store = yield* SkillPlacementStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projection_projects SET workspace_root = ${otherRepo} WHERE project_id = ${PROJECT_1}`;
        assert.strictEqual((yield* startup.classifyOnStart()).readiness, "ready");

        const refusedRestore = yield* placements.previewCopyRepair({
          session: SESSION,
          environmentId: ENV_ID,
          opId,
          disposition: "restore",
        });
        assert.strictEqual(refusedRestore.status, "refused");
        if (refusedRestore.status === "refused") {
          assert.strictEqual(refusedRestore.reason, "checkout-unregistered");
          assert.include(refusedRestore.guidance, expectedSentence);
        }

        const readyPrev = yield* placements.previewCopyRepair({
          session: SESSION,
          environmentId: ENV_ID,
          opId,
          disposition: "acknowledge",
        });
        assert.strictEqual(readyPrev.status, "ready");
        if (readyPrev.status !== "ready") return;
        assert.strictEqual(readyPrev.finishDisposition, "checkout-unregistered");
        assert.include(readyPrev.disclosures.reviewSummary ?? "", expectedSentence);

        countingApplyObservations = true;
        const applied = yield* placements.applyCopyRepair({
          session: SESSION,
          environmentId: ENV_ID,
          reviewId: readyPrev.reviewId,
          requestId: SkillOperationRequestId.make("req-r96d-ack"),
        });
        countingApplyObservations = false;

        assert.strictEqual(applyObservations, 2);
        assert.isTrue(returnedSlotBeforeCommit);
        assert.isTrue(NodeFS.existsSync(quarantineSlot));
        assert.strictEqual(applied.operation.status, "applied");
        assert.strictEqual(applied.operation.finishDetails?.reason, "checkout-unregistered");
        assert.strictEqual(
          (yield* journal.findById(opId, { includePaths: false }))?.status,
          "retired",
        );
        assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
        const claims = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims
          WHERE op_id IN (${opId}, ${applied.operation.opId})
        `;
        assert.strictEqual(claims[0]?.count, 0);
        assert.isFalse(NodeFS.existsSync(fx.path.join(fx.undoRoot, opId)));
      }).pipe(
        Effect.provide(
          fx.buildRuntimeLayer({
            wrapWorker: (real) => ({
              ...real,
              dispatch: (job) =>
                real.dispatch(job).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (countingApplyObservations && job.op === "listLeftovers") {
                        applyObservations += 1;
                      }
                    }),
                  ),
                ),
            }),
            wrapJournal: (real) => ({
              ...real,
              markStepDone: (...args) =>
                Effect.suspend(() => {
                  if (
                    countingApplyObservations &&
                    applyObservations === 2 &&
                    !returnedSlotBeforeCommit
                  ) {
                    NodeFS.renameSync(parkedQuarantine, quarantineSlot);
                    returnedSlotBeforeCommit = true;
                  }
                  return real.markStepDone(...args);
                }),
            }),
          }),
        ),
      );
    }).pipe(Effect.provide(runLayer)),
  );
});
