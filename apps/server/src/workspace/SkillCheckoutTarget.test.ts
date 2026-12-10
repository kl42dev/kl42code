// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local git CLI fixture setup in tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, type TaskFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import {
  makeListT3WorktreeCheckouts,
  makeResolveSkillCheckout,
  makeResolveSkillTrackedFolders,
  resolvePathBounded,
  SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES,
  SKILL_CHECKOUT_MAX_PARENT_STEPS,
  SKILL_CHECKOUT_MAX_PATH_SEGMENTS,
  SKILL_CHECKOUT_MAX_SYMLINK_STEPS,
  SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS,
  SKILL_TRACKED_FOLDERS_MAX,
  SkillCheckoutTargetError,
} from "./SkillCheckoutTarget.ts";
import { TaskFolderStore } from "./TaskFolderStore.ts";

const runLocalGit = (cwd: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", args, {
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

const PROJECT_ID = ProjectId.make("project-a");
const OTHER_PROJECT_ID = ProjectId.make("project-b");

const emptyTaskFolderStore = Layer.succeed(
  TaskFolderStore,
  TaskFolderStore.of({
    findContaining: () => Effect.succeed(null),
    list: Effect.succeed([]),
    put: () => Effect.void,
    remove: () => Effect.void,
  }),
);

const taskFolderStoreWith = (taskFolders: ReadonlyArray<TaskFolder>) =>
  Layer.succeed(
    TaskFolderStore,
    TaskFolderStore.of({
      findContaining: (target) =>
        Effect.sync(
          () =>
            taskFolders.find(
              (folder) =>
                target === folder.root ||
                target.startsWith(`${folder.root}/`) ||
                target === folder.projectPath ||
                target.startsWith(`${folder.projectPath}/`),
            ) ?? null,
        ),
      list: Effect.succeed(taskFolders),
      put: () => Effect.void,
      remove: () => Effect.void,
    }),
  );

/** Creates a minimal synthetic Git repository + optional linked worktree metadata on disk. */
const createGitWorktreeFixture = Effect.fn(function* (input: {
  readonly root: string;
  readonly repoName: string;
  readonly worktreeName: string;
  readonly worktreeDir: string;
  readonly createWorktreeDir?: boolean;
  readonly writeBacklink?: boolean;
  readonly writeT3Marker?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoDir = path.join(input.root, input.repoName);
  const gitDir = path.join(repoDir, ".git");
  const wtGitDir = path.join(gitDir, "worktrees", input.worktreeName);
  yield* fs.makeDirectory(wtGitDir, { recursive: true });
  yield* fs.writeFileString(path.join(wtGitDir, "commondir"), "../..\n");
  if (input.writeBacklink !== false) {
    yield* fs.writeFileString(
      path.join(wtGitDir, "gitdir"),
      `${path.join(input.worktreeDir, ".git")}\n`,
    );
  }
  if (input.writeT3Marker === true) {
    yield* fs.writeFileString(
      path.join(wtGitDir, T3_WORKTREE_MARKER),
      "This worktree was created by T3 Code.\n",
    );
  }
  if (input.createWorktreeDir !== false) {
    yield* fs.makeDirectory(input.worktreeDir, { recursive: true });
    yield* fs.writeFileString(path.join(input.worktreeDir, ".git"), `gitdir: ${wtGitDir}\n`);
  }
  return { repoDir, gitDir, wtGitDir };
});

it.live("lists only marked, registered Git worktrees and stops above the registration cap", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const repo = path.join(root, "repo");
    yield* fs.makeDirectory(repo);
    runLocalGit(repo, ["init", "-q"]);
    runLocalGit(repo, ["commit", "-q", "--allow-empty", "-m", "root"]);
    const common = path.join(repo, ".git");
    assert.deepStrictEqual(yield* makeListT3WorktreeCheckouts(common), []);

    for (const name of ["marked", "manual", "broken"]) {
      runLocalGit(repo, ["worktree", "add", "-q", "--detach", path.join(root, name)]);
      if (name !== "manual") {
        yield* fs.writeFileString(path.join(common, "worktrees", name, T3_WORKTREE_MARKER), "T3");
      }
    }
    yield* fs.writeFileString(
      path.join(common, "worktrees", "broken", "gitdir"),
      path.join(root, "manual", ".git") + "\n",
    );
    assert.deepStrictEqual(yield* makeListT3WorktreeCheckouts(common), [path.join(root, "marked")]);

    for (let i = 3; i <= SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS; i += 1) {
      yield* fs.makeDirectory(path.join(common, "worktrees", `registration-${i}`));
    }
    assert.strictEqual(yield* makeListT3WorktreeCheckouts(common), "exhausted");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("SkillCheckoutTarget", (it) => {
  it.effect("resolves a registered project directory and rejects files or missing roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-" }),
      );
      const repoDir = path.join(root, "repo");
      const filePath = path.join(root, "not-a-dir.txt");
      yield* fs.makeDirectory(repoDir);
      yield* fs.writeFileString(filePath, "hello");

      const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(emptyTaskFolderStore));

      assert.deepStrictEqual(
        yield* resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: null }),
        { kind: "registered", cwd: repoDir },
      );

      const fileError = yield* Effect.flip(
        resolve({ projectId: PROJECT_ID, workspaceRoot: filePath, worktreePath: null }),
      );
      assert.instanceOf(fileError, SkillCheckoutTargetError);
      assert.strictEqual(fileError.reason, "wrong-type");
      assert.isFalse(fileError.message.includes(filePath));

      const missingError = yield* Effect.flip(
        resolve({
          projectId: PROJECT_ID,
          workspaceRoot: path.join(root, "missing"),
          worktreePath: null,
        }),
      );
      assert.strictEqual(missingError.reason, "unreadable");
    }),
  );

  it.effect(
    "verifies a Git worktree by same common dir + backlink and rejects forgeries or other repos",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-git-" }),
        );
        const validWt = path.join(root, "wt-valid");
        const { repoDir, wtGitDir } = yield* createGitWorktreeFixture({
          root,
          repoName: "repo-a",
          worktreeName: "wt-valid",
          worktreeDir: validWt,
        });

        const forgedWt = path.join(root, "wt-forged");
        yield* fs.makeDirectory(forgedWt);
        yield* fs.writeFileString(path.join(forgedWt, ".git"), `gitdir: ${wtGitDir}\n`);

        const otherWt = path.join(root, "wt-other");
        yield* createGitWorktreeFixture({
          root,
          repoName: "repo-b",
          worktreeName: "wt-other",
          worktreeDir: otherWt,
        });

        const managedShortcutDir = path.join(root, "managed-worktrees", "unowned-wt");
        yield* fs.makeDirectory(managedShortcutDir, { recursive: true });

        const symlinkEscape = path.join(root, "wt-escape");
        const unrelatedDir = path.join(root, "outside");
        yield* fs.makeDirectory(unrelatedDir);
        yield* fs.symlink(unrelatedDir, symlinkEscape);

        const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(emptyTaskFolderStore));

        assert.deepStrictEqual(
          yield* resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: validWt }),
          { kind: "worktree", cwd: validWt },
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: forgedWt }),
          )).reason,
          "unverified",
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: otherWt }),
          )).reason,
          "wrong-project",
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: repoDir,
              worktreePath: managedShortcutDir,
            }),
          )).reason,
          "unverified",
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: repoDir,
              worktreePath: symlinkEscape,
            }),
          )).reason,
          "unverified",
        );
      }),
  );

  it.effect("verifies exact TaskFolder ownership and rejects wrong project or nested subdirs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-tf-" }),
      );
      const repoDir = path.join(root, "repo-a");
      const taskRoot = path.join(root, "task-1");
      const taskProjectPath = path.join(taskRoot, "repo-a");
      const nestedSubdir = path.join(taskProjectPath, "nested");
      yield* fs.makeDirectory(repoDir, { recursive: true });
      yield* fs.makeDirectory(nestedSubdir, { recursive: true });

      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: PROJECT_ID,
        projectRoot: repoDir,
        anchor: root,
        projectPath: taskProjectPath,
        projectIsWorktree: false,
        repositories: [],
      };

      const resolve = yield* makeResolveSkillCheckout.pipe(
        Effect.provide(taskFolderStoreWith([taskFolder])),
      );

      assert.deepStrictEqual(
        yield* resolve({
          projectId: PROJECT_ID,
          workspaceRoot: repoDir,
          worktreePath: taskProjectPath,
        }),
        { kind: "worktree", cwd: taskProjectPath },
      );

      assert.deepStrictEqual(
        yield* resolve({
          projectId: PROJECT_ID,
          workspaceRoot: repoDir,
          worktreePath: taskRoot,
        }),
        { kind: "worktree", cwd: taskRoot },
      );

      assert.strictEqual(
        (yield* Effect.flip(
          resolve({
            projectId: OTHER_PROJECT_ID,
            workspaceRoot: repoDir,
            worktreePath: taskProjectPath,
          }),
        )).reason,
        "wrong-project",
      );

      assert.strictEqual(
        (yield* Effect.flip(
          resolve({
            projectId: PROJECT_ID,
            workspaceRoot: repoDir,
            worktreePath: nestedSubdir,
          }),
        )).reason,
        "unverified",
      );
    }),
  );

  it.effect(
    "distinguishes verified missing worktrees from pruned, unmarked, unreadable, or dangling paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-missing-" }),
        );
        const markedMissing = path.join(root, "wt-marked-missing");
        const unmarkedMissing = path.join(root, "wt-unmarked-missing");
        const { repoDir, gitDir } = yield* createGitWorktreeFixture({
          root,
          repoName: "repo-a",
          worktreeName: "wt-marked",
          worktreeDir: markedMissing,
          createWorktreeDir: false,
          writeT3Marker: true,
        });

        const unmarkedGitDir = path.join(gitDir, "worktrees", "wt-unmarked");
        yield* fs.makeDirectory(unmarkedGitDir, { recursive: true });
        yield* fs.writeFileString(path.join(unmarkedGitDir, "commondir"), "../..\n");
        yield* fs.writeFileString(
          path.join(unmarkedGitDir, "gitdir"),
          `${path.join(unmarkedMissing, ".git")}\n`,
        );

        const taskMissingRoot = path.join(root, "task-missing");
        const taskMissingProject = path.join(taskMissingRoot, "repo-a");
        const taskFolder: TaskFolder = {
          root: taskMissingRoot,
          projectId: PROJECT_ID,
          projectRoot: repoDir,
          anchor: root,
          projectPath: taskMissingProject,
          projectIsWorktree: true,
          repositories: [],
        };

        const danglingLink = path.join(root, "dangling-wt");
        yield* fs.symlink(path.join(root, "does-not-exist"), danglingLink);

        const lockedParent = path.join(root, "locked-parent");
        yield* fs.makeDirectory(lockedParent);
        yield* fs.chmod(lockedParent, 0o000);

        const resolve = yield* makeResolveSkillCheckout.pipe(
          Effect.provide(taskFolderStoreWith([taskFolder])),
        );

        try {
          assert.deepStrictEqual(
            yield* resolve({
              projectId: PROJECT_ID,
              workspaceRoot: repoDir,
              worktreePath: markedMissing,
            }),
            { kind: "worktree-missing", registeredCwd: repoDir },
          );

          assert.deepStrictEqual(
            yield* resolve({
              projectId: PROJECT_ID,
              workspaceRoot: repoDir,
              worktreePath: taskMissingProject,
            }),
            { kind: "worktree-missing", registeredCwd: repoDir },
          );

          assert.strictEqual(
            (yield* Effect.flip(
              resolve({
                projectId: PROJECT_ID,
                workspaceRoot: repoDir,
                worktreePath: unmarkedMissing,
              }),
            )).reason,
            "unverified",
          );

          assert.strictEqual(
            (yield* Effect.flip(
              resolve({
                projectId: PROJECT_ID,
                workspaceRoot: repoDir,
                worktreePath: path.join(root, "pruned-wt"),
              }),
            )).reason,
            "unverified",
          );

          assert.strictEqual(
            (yield* Effect.flip(
              resolve({
                projectId: PROJECT_ID,
                workspaceRoot: repoDir,
                worktreePath: danglingLink,
              }),
            )).reason,
            "wrong-type",
          );

          assert.strictEqual(
            (yield* Effect.flip(
              resolve({
                projectId: PROJECT_ID,
                workspaceRoot: repoDir,
                worktreePath: path.join(lockedParent, "child"),
              }),
            )).reason,
            "unreadable",
          );
        } finally {
          yield* fs.chmod(lockedParent, 0o755).pipe(Effect.ignore);
        }
      }),
  );

  it.effect("treats symlink, parent, registration, and metadata cap exhaustion as unverified", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-caps-" }),
      );
      const repoDir = path.join(root, "repo-a");
      yield* fs.makeDirectory(path.join(repoDir, ".git", "worktrees"), { recursive: true });

      const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(emptyTaskFolderStore));

      // Symlink loop (> 32 hops).
      const loopA = path.join(root, "loop-a");
      const loopB = path.join(root, "loop-b");
      yield* fs.symlink(loopB, loopA);
      yield* fs.symlink(loopA, loopB);
      assert.strictEqual(
        (yield* Effect.flip(
          resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: loopA }),
        )).reason,
        "unverified",
      );

      // Symlink chain of 33 hops (> 32 cap).
      const chainTarget = path.join(root, "chain-target");
      yield* fs.makeDirectory(chainTarget);
      let prev = chainTarget;
      for (let i = 0; i <= SKILL_CHECKOUT_MAX_SYMLINK_STEPS; i += 1) {
        const next = path.join(root, `hop-${i}`);
        yield* fs.symlink(prev, next);
        prev = next;
      }
      assert.strictEqual(
        (yield* Effect.flip(
          resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: prev }),
        )).reason,
        "unverified",
      );

      // Deep missing path (> 32 missing levels).
      const deepMissing = path.join(
        root,
        ...Array.from({ length: SKILL_CHECKOUT_MAX_PARENT_STEPS + 2 }, (_, idx) => `d${idx}`),
      );
      assert.strictEqual(
        (yield* Effect.flip(
          resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: deepMissing }),
        )).reason,
        "unverified",
      );

      // Oversize .git metadata (> 8 KiB).
      const oversizeWt = path.join(root, "wt-oversize");
      yield* fs.makeDirectory(oversizeWt);
      yield* fs.writeFileString(
        path.join(oversizeWt, ".git"),
        `gitdir: ${"a".repeat(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES + 10)}\n`,
      );
      assert.strictEqual(
        (yield* Effect.flip(
          resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: oversizeWt }),
        )).reason,
        "unverified",
      );

      // > 256 registrations under .git/worktrees.
      const missingWt = path.join(root, "wt-many");
      const worktreesDir = path.join(repoDir, ".git", "worktrees");
      for (let i = 0; i <= SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS; i += 1) {
        yield* fs.makeDirectory(path.join(worktreesDir, `wt-${String(i).padStart(3, "0")}`));
      }
      assert.strictEqual(
        (yield* Effect.flip(
          resolve({ projectId: PROJECT_ID, workspaceRoot: repoDir, worktreePath: missingWt }),
        )).reason,
        "unverified",
      );
    }),
  );

  it.effect(
    "resolves project tracked folders with verified task-folder placements, rejects escapes, and caps before canonicalizing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-tracked-" }),
        );
        const repoDir = path.join(root, "repo-a");
        const trackedA = path.join(root, "lib-a");
        const trackedB = path.join(root, "lib-b");
        const outsideEscape = path.join(root, "outside-secret");
        const taskRoot = path.join(root, "task-1");
        const taskProject = path.join(taskRoot, "repo-a");
        const placedA = path.join(taskRoot, "lib-a");
        const escapedB = path.join(taskRoot, "lib-b-link");
        for (const dir of [trackedB, outsideEscape]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        yield* createGitWorktreeFixture({
          root,
          repoName: "repo-a",
          worktreeName: "wt-repo-a",
          worktreeDir: taskProject,
        });
        yield* createGitWorktreeFixture({
          root,
          repoName: "lib-a",
          worktreeName: "wt-lib-a",
          worktreeDir: placedA,
        });
        yield* fs.symlink(outsideEscape, escapedB);

        const taskFolder: TaskFolder = {
          root: taskRoot,
          projectId: PROJECT_ID,
          projectRoot: repoDir,
          anchor: root,
          projectPath: taskProject,
          projectIsWorktree: true,
          repositories: [
            { name: "lib-a", repositoryPath: trackedA, worktreePath: placedA },
            { name: "lib-b", repositoryPath: trackedB, worktreePath: escapedB },
          ],
        };

        const resolveTracked = yield* makeResolveSkillTrackedFolders.pipe(
          Effect.provide(taskFolderStoreWith([taskFolder])),
        );

        const result = yield* resolveTracked({
          projectId: PROJECT_ID,
          workspaceRoot: repoDir,
          resolvedCheckout: { kind: "worktree", cwd: taskProject },
          worktreePath: taskProject,
          trackedFolders: [{ path: trackedA }, { path: trackedB }],
          maxRoots: 10,
        });
        assert.isFalse(result.truncated);
        assert.deepStrictEqual(result.directories, [placedA, trackedB]);

        const capped = yield* resolveTracked({
          projectId: PROJECT_ID,
          workspaceRoot: repoDir,
          resolvedCheckout: { kind: "registered", cwd: repoDir },
          worktreePath: null,
          trackedFolders: [{ path: trackedA }, { path: trackedB }],
          maxRoots: 1,
        });
        assert.isTrue(capped.truncated);
        assert.deepStrictEqual(capped.directories, [trackedA]);
        assert.strictEqual(SKILL_TRACKED_FOLDERS_MAX, 64);

        const resolvedMissing = yield* resolvePathBounded(path.join(root, "absent-dir", "leaf"));
        assert.strictEqual(resolvedMissing.status, "not-found");
        if (resolvedMissing.status === "not-found") {
          assert.strictEqual(
            resolvedMissing.canonicalLocation,
            path.join(root, "absent-dir", "leaf"),
          );
          assert.isFalse(resolvedMissing.traversedLeafSymlink);
        }
      }),
  );

  it.effect(
    "P1-2: rejects replaced Git task-folder checkout, repointed task symlink, and plain task replaced by foreign repo",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-p1-2-" }),
        );

        // 1) Recorded Git worktree task folder (projectIsWorktree: true) replaced by an ordinary directory.
        const gitRepo = path.join(root, "repo-git");
        yield* fs.makeDirectory(path.join(gitRepo, ".git", "worktrees"), { recursive: true });
        const replacedTaskRoot = path.join(root, "task-replaced");
        const replacedProjectPath = path.join(replacedTaskRoot, "repo-git");
        yield* fs.makeDirectory(replacedProjectPath, { recursive: true });
        const replacedGitTaskFolder: TaskFolder = {
          root: replacedTaskRoot,
          projectId: PROJECT_ID,
          projectRoot: gitRepo,
          anchor: root,
          projectPath: replacedProjectPath,
          projectIsWorktree: true,
          repositories: [],
        };

        // 2) Recorded task folder whose projectPath was repointed by a symlink outside taskFolder.root.
        const outsideDir = path.join(root, "outside-target");
        yield* fs.makeDirectory(outsideDir, { recursive: true });
        const repointedTaskRoot = path.join(root, "task-repointed");
        const repointedProjectPath = path.join(repointedTaskRoot, "repo-plain");
        const plainProject = path.join(root, "repo-plain");
        yield* fs.makeDirectory(repointedTaskRoot, { recursive: true });
        yield* fs.makeDirectory(plainProject, { recursive: true });
        yield* fs.symlink(outsideDir, repointedProjectPath);
        const repointedTaskFolder: TaskFolder = {
          root: repointedTaskRoot,
          projectId: PROJECT_ID,
          projectRoot: plainProject,
          anchor: root,
          projectPath: repointedProjectPath,
          projectIsWorktree: false,
          repositories: [],
        };

        // 3) Plain multi-repo task folder whose projectPath was replaced by a foreign Git repo.
        const foreignRepoTaskRoot = path.join(root, "task-foreign-repo");
        const foreignRepoProjectPath = path.join(foreignRepoTaskRoot, "repo-plain");
        yield* fs.makeDirectory(path.join(foreignRepoProjectPath, ".git"), { recursive: true });
        const foreignRepoTaskFolder: TaskFolder = {
          root: foreignRepoTaskRoot,
          projectId: PROJECT_ID,
          projectRoot: plainProject,
          anchor: root,
          projectPath: foreignRepoProjectPath,
          projectIsWorktree: false,
          repositories: [],
        };

        // 4) Plain multi-repo task folder whose recorded repo worktrees were replaced by plain dirs,
        //    vs one with a genuine live Git worktree placement.
        const trackedRepo = path.join(root, "tracked-repo");
        const validMultiTaskRoot = path.join(root, "task-multi-valid");
        const validMultiProjectPath = path.join(validMultiTaskRoot, "repo-plain");
        const validTrackedPlacement = path.join(validMultiTaskRoot, "tracked-repo");
        yield* fs.makeDirectory(validMultiProjectPath, { recursive: true });
        yield* createGitWorktreeFixture({
          root,
          repoName: "tracked-repo",
          worktreeName: "wt-tracked",
          worktreeDir: validTrackedPlacement,
        });
        const validMultiTaskFolder: TaskFolder = {
          root: validMultiTaskRoot,
          projectId: PROJECT_ID,
          projectRoot: plainProject,
          anchor: root,
          projectPath: validMultiProjectPath,
          projectIsWorktree: false,
          repositories: [
            {
              name: "tracked-repo",
              repositoryPath: trackedRepo,
              worktreePath: validTrackedPlacement,
            },
          ],
        };

        const replacedMultiTaskRoot = path.join(root, "task-multi-replaced");
        const replacedMultiProjectPath = path.join(replacedMultiTaskRoot, "repo-plain");
        const replacedTrackedPlacement = path.join(replacedMultiTaskRoot, "tracked-repo");
        yield* fs.makeDirectory(replacedMultiProjectPath, { recursive: true });
        yield* fs.makeDirectory(replacedTrackedPlacement, { recursive: true });
        const replacedMultiTaskFolder: TaskFolder = {
          root: replacedMultiTaskRoot,
          projectId: PROJECT_ID,
          projectRoot: plainProject,
          anchor: root,
          projectPath: replacedMultiProjectPath,
          projectIsWorktree: false,
          repositories: [
            {
              name: "tracked-repo",
              repositoryPath: trackedRepo,
              worktreePath: replacedTrackedPlacement,
            },
          ],
        };

        const storeLayer = taskFolderStoreWith([
          replacedGitTaskFolder,
          repointedTaskFolder,
          foreignRepoTaskFolder,
          validMultiTaskFolder,
          replacedMultiTaskFolder,
        ]);
        const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(storeLayer));

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: gitRepo,
              worktreePath: replacedProjectPath,
            }),
          )).reason,
          "unverified",
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: plainProject,
              worktreePath: repointedProjectPath,
            }),
          )).reason,
          "unverified",
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: plainProject,
              worktreePath: foreignRepoProjectPath,
            }),
          )).reason,
          "wrong-project",
        );

        assert.deepStrictEqual(
          yield* resolve({
            projectId: PROJECT_ID,
            workspaceRoot: plainProject,
            worktreePath: validMultiProjectPath,
          }),
          { kind: "worktree", cwd: validMultiProjectPath },
        );

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: plainProject,
              worktreePath: replacedMultiProjectPath,
            }),
          )).reason,
          "unverified",
        );

        // Tracked-folder helper must also refuse a replaced plain directory at a recorded Git placement.
        const resolveTracked = yield* makeResolveSkillTrackedFolders.pipe(
          Effect.provide(storeLayer),
        );
        const trackedFallback = yield* resolveTracked({
          projectId: PROJECT_ID,
          workspaceRoot: plainProject,
          resolvedCheckout: { kind: "worktree", cwd: replacedMultiProjectPath },
          worktreePath: replacedMultiProjectPath,
          trackedFolders: [{ path: trackedRepo }],
        });
        assert.deepStrictEqual(trackedFallback.directories, [trackedRepo]);
      }),
  );

  it.effect(
    "P2-2: real Git subdirectory, nested .git directory, bare common dir, and hardened missing registrations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-p2-2-" }),
        );
        const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(emptyTaskFolderStore));

        // 1) Real local Git repo with a registered subdirectory + linked worktree + nested .git directory.
        const monoRepo = path.join(root, "mono");
        const monoSubdir = path.join(monoRepo, "packages", "app");
        yield* fs.makeDirectory(monoSubdir, { recursive: true });
        runLocalGit(monoRepo, ["init", "-b", "main"]);
        yield* fs.writeFileString(path.join(monoSubdir, "README.md"), "app\n");
        runLocalGit(monoRepo, ["add", "."]);
        runLocalGit(monoRepo, ["commit", "-m", "init"]);

        const linkedWt = path.join(root, "mono-wt");
        runLocalGit(monoRepo, ["worktree", "add", "-b", "feature", linkedWt, "HEAD"]);
        const linkedSubdir = path.join(linkedWt, "packages", "app");

        // Clean matching subdirectory resolves to worktree.
        assert.deepStrictEqual(
          yield* resolve({
            projectId: PROJECT_ID,
            workspaceRoot: monoSubdir,
            worktreePath: linkedSubdir,
          }),
          { kind: "worktree", cwd: linkedSubdir },
        );

        // Turn the linked subdirectory into a separate nested repo with a .git directory -> wrong-project!
        runLocalGit(linkedSubdir, ["init", "-b", "main"]);
        const inventoryLinkedSubdirError = yield* Effect.flip(
          resolve({
            projectId: PROJECT_ID,
            workspaceRoot: monoSubdir,
            worktreePath: linkedSubdir,
          }),
        );
        assert.strictEqual(inventoryLinkedSubdirError.reason, "wrong-project");
        assert.isUndefined(inventoryLinkedSubdirError.structuralReason);

        // 2) Real local bare repository + linked worktree -> resolves to worktree.
        const bareRepo = path.join(root, "bare.git");
        yield* fs.makeDirectory(bareRepo, { recursive: true });
        runLocalGit(bareRepo, ["init", "--bare", "-b", "main"]);
        runLocalGit(monoRepo, ["push", bareRepo, "main"]);
        const bareWt = path.join(root, "bare-wt");
        runLocalGit(bareRepo, ["worktree", "add", bareWt, "main"]);
        assert.deepStrictEqual(
          yield* resolve({
            projectId: PROJECT_ID,
            workspaceRoot: bareRepo,
            worktreePath: bareWt,
          }),
          { kind: "worktree", cwd: bareWt },
        );

        // 3) Hardened missing registration checks:
        //    (a) bad gitdir basename (not .git)
        //    (b) bad commondir pointing elsewhere
        //    (c) symlinked worktrees registrations directory
        const badMissingRepo = path.join(root, "repo-bad-missing");
        const otherDir = path.join(root, "other-common");
        yield* fs.makeDirectory(otherDir, { recursive: true });
        const badBasenameWt = path.join(root, "wt-bad-basename");
        const badCommonWt = path.join(root, "wt-bad-common");

        const regA = path.join(badMissingRepo, ".git", "worktrees", "reg-a");
        yield* fs.makeDirectory(regA, { recursive: true });
        yield* fs.writeFileString(path.join(regA, "commondir"), "../..\n");
        yield* fs.writeFileString(
          path.join(regA, "gitdir"),
          `${path.join(badBasenameWt, "not-git")}\n`,
        );
        yield* fs.writeFileString(path.join(regA, T3_WORKTREE_MARKER), "t3\n");

        const regB = path.join(badMissingRepo, ".git", "worktrees", "reg-b");
        yield* fs.makeDirectory(regB, { recursive: true });
        yield* fs.writeFileString(path.join(regB, "commondir"), `${otherDir}\n`);
        yield* fs.writeFileString(path.join(regB, "gitdir"), `${path.join(badCommonWt, ".git")}\n`);
        yield* fs.writeFileString(path.join(regB, T3_WORKTREE_MARKER), "t3\n");

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: badMissingRepo,
              worktreePath: badBasenameWt,
            }),
          )).reason,
          "unverified",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: badMissingRepo,
              worktreePath: badCommonWt,
            }),
          )).reason,
          "unverified",
        );

        const symlinkRegRepo = path.join(root, "repo-symlink-worktrees");
        const externalRegs = path.join(root, "external-worktrees");
        const symlinkMissingWt = path.join(root, "wt-symlink-reg");
        yield* fs.makeDirectory(path.join(symlinkRegRepo, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(externalRegs, "wt-ext"), { recursive: true });
        yield* fs.writeFileString(
          path.join(externalRegs, "wt-ext", "commondir"),
          `${path.join(symlinkRegRepo, ".git")}\n`,
        );
        yield* fs.writeFileString(
          path.join(externalRegs, "wt-ext", "gitdir"),
          `${path.join(symlinkMissingWt, ".git")}\n`,
        );
        yield* fs.writeFileString(path.join(externalRegs, "wt-ext", T3_WORKTREE_MARKER), "t3\n");
        yield* fs.symlink(externalRegs, path.join(symlinkRegRepo, ".git", "worktrees"));

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: symlinkRegRepo,
              worktreePath: symlinkMissingWt,
            }),
          )).reason,
          "unverified",
        );
      }),
  );

  it.effect(
    "P2-3: preserves POSIX backslash filenames, bounds existing path depth, and passes canonical bounded paths to TaskFolderStore",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-target-p2-3-" }),
        );

        // 1) On POSIX, literal backslash in a directory name is NOT a path separator.
        if (path.sep === "/") {
          const backslashDir = path.join(root, "foo\\bar");
          yield* fs.makeDirectory(backslashDir, { recursive: true });
          const resolve = yield* makeResolveSkillCheckout.pipe(
            Effect.provide(emptyTaskFolderStore),
          );
          assert.deepStrictEqual(
            yield* resolve({
              projectId: PROJECT_ID,
              workspaceRoot: backslashDir,
              worktreePath: null,
            }),
            { kind: "registered", cwd: backslashDir },
          );
        }

        // 2) An existing directory deeper than the path segment cap fails as exhausted/unverified
        //    without calling TaskFolderStore.findContaining.
        let deepExisting = root;
        for (let i = 0; i < SKILL_CHECKOUT_MAX_PATH_SEGMENTS + 6; i += 1) {
          deepExisting = path.join(deepExisting, `s${i}`);
        }
        yield* fs.makeDirectory(deepExisting, { recursive: true });

        const seenTargets: Array<string> = [];
        const spyStore = Layer.succeed(
          TaskFolderStore,
          TaskFolderStore.of({
            findContaining: (target) =>
              Effect.sync(() => {
                seenTargets.push(target);
                return null;
              }),
            list: Effect.succeed([]),
            put: () => Effect.void,
            remove: () => Effect.void,
          }),
        );
        const repoDir = path.join(root, "repo-a");
        yield* fs.makeDirectory(repoDir, { recursive: true });
        const resolve = yield* makeResolveSkillCheckout.pipe(Effect.provide(spyStore));

        assert.strictEqual(
          (yield* Effect.flip(
            resolve({
              projectId: PROJECT_ID,
              workspaceRoot: repoDir,
              worktreePath: deepExisting,
            }),
          )).reason,
          "unverified",
        );
        assert.deepStrictEqual(seenTargets, []);

        // 3) Symlinked worktreePath passes its already-canonicalized target to TaskFolderStore.findContaining.
        const realDir = path.join(root, "real-wt");
        const linkDir = path.join(root, "link-wt");
        yield* fs.makeDirectory(realDir, { recursive: true });
        yield* fs.symlink(realDir, linkDir);
        yield* Effect.flip(
          resolve({
            projectId: PROJECT_ID,
            workspaceRoot: repoDir,
            worktreePath: linkDir,
          }),
        );
        assert.deepStrictEqual(seenTargets, [realDir]);

        const layout = path.join(root, "sibling-projects");
        const project = path.join(layout, "..client");
        const task = path.join(root, "task-leading-dot");
        const projectPlacement = path.join(task, "..client");
        const trackedPlacement = path.join(task, "tracked");
        yield* fs.makeDirectory(project, { recursive: true });
        yield* fs.makeDirectory(projectPlacement, { recursive: true });
        const { repoDir: tracked } = yield* createGitWorktreeFixture({
          root: layout,
          repoName: "tracked",
          worktreeName: "task-tracked",
          worktreeDir: trackedPlacement,
        });
        const resolveTask = yield* makeResolveSkillCheckout.pipe(
          Effect.provide(
            taskFolderStoreWith([
              {
                root: task,
                projectId: PROJECT_ID,
                projectRoot: project,
                anchor: layout,
                projectPath: projectPlacement,
                projectIsWorktree: false,
                repositories: [
                  { name: "tracked", repositoryPath: tracked, worktreePath: trackedPlacement },
                ],
              },
            ]),
          ),
        );
        const taskCheckout = yield* resolveTask({
          projectId: PROJECT_ID,
          workspaceRoot: project,
          worktreePath: projectPlacement,
        }).pipe(Effect.result);

        const subdir = path.join(tracked, "..client");
        const missing = path.join(root, "missing-leading-dot-worktree");
        yield* fs.makeDirectory(subdir);
        yield* createGitWorktreeFixture({
          root: layout,
          repoName: "tracked",
          worktreeName: "removed-tracked",
          worktreeDir: missing,
          createWorktreeDir: false,
          writeT3Marker: true,
        });
        const missingCheckout = yield* resolve({
          projectId: PROJECT_ID,
          workspaceRoot: subdir,
          worktreePath: path.join(missing, "..client"),
        }).pipe(Effect.result);

        assert.deepStrictEqual(
          [taskCheckout, missingCheckout].map((result) =>
            result._tag === "Success" ? result.success : result.failure.reason,
          ),
          [
            { kind: "worktree", cwd: projectPlacement },
            { kind: "worktree-missing", registeredCwd: subdir },
          ],
        );
      }),
  );
});
