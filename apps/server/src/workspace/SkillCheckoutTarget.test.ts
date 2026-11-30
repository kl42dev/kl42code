import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, type TaskFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import {
  makeResolveSkillCheckout,
  makeResolveSkillTrackedFolders,
  resolvePathBounded,
  SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES,
  SKILL_CHECKOUT_MAX_PARENT_STEPS,
  SKILL_CHECKOUT_MAX_SYMLINK_STEPS,
  SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS,
  SKILL_TRACKED_FOLDERS_MAX,
  SkillCheckoutTargetError,
} from "./SkillCheckoutTarget.ts";
import { TaskFolderStore } from "./TaskFolderStore.ts";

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
        for (const dir of [repoDir, trackedA, trackedB, outsideEscape, taskProject, placedA]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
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
});
