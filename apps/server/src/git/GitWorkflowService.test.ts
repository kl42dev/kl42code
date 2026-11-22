import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { makeIsT3CreatedWorktree } from "../worktreeOwnership.ts";

const workflowLayer = GitWorkflowService.layer.pipe(
  Layer.provide(
    Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
    }),
  ),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(workflowLayer)),
  );

  it.effect("removes only worktrees T3 created, and still knows them once they are missing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const isT3CreatedWorktree = yield* makeIsT3CreatedWorktree;
      const repo = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-owned-worktrees-" }),
        "repo",
      );
      // A project rooted in a subfolder of the repository.
      const project = path.join(repo, "app");
      yield* fileSystem.makeDirectory(project, { recursive: true });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.setupRepo", cwd: repo, args });
      yield* git(["init", "-b", "main"]);
      yield* fileSystem.writeFileString(path.join(repo, "t3.json"), '{"worktreesDirectory":".wt"}');
      yield* fileSystem.writeFileString(path.join(repo, ".gitignore"), "/.wt/\n");
      yield* git(["add", "."]);
      yield* git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
      const create = (newRefName: string) =>
        driver
          .createWorktree({ cwd: project, refName: "main", newRefName, path: null })
          .pipe(Effect.map((result) => result.worktree.path));
      const removed = yield* create("removed");
      const missing = yield* create("missing");
      assert.equal(path.dirname(removed), path.join(yield* fileSystem.realPath(repo), ".wt"));
      const mine = path.join(repo, ".wt", "hub", "mine");
      yield* git(["worktree", "add", "-b", "mine", mine]);

      const refused = yield* workflow
        .removeWorktree({ cwd: repo, path: mine, force: true })
        .pipe(Effect.flip);
      assert.match(refused.message, /did not create this worktree/);
      assert.isTrue(yield* fileSystem.exists(mine));
      // Removing it recursively would take a worktree nested inside it along.
      const nestedUser = path.join(removed, ".wt", "user-owned");
      yield* git(["worktree", "add", "-b", "nested-user", nestedUser]);
      const nested = yield* workflow
        .removeWorktree({ cwd: repo, path: removed, force: true })
        .pipe(Effect.flip);
      assert.match(nested.message, /Another worktree is inside this one/);
      assert.isTrue(yield* fileSystem.exists(nestedUser));
      yield* git(["worktree", "remove", nestedUser]);
      yield* workflow.removeWorktree({ cwd: repo, path: removed, force: true });
      assert.isFalse(yield* fileSystem.exists(removed));

      // Turn start and rollback ask about a deleted directory before pruning it.
      yield* fileSystem.remove(missing, { recursive: true });
      yield* fileSystem.remove(mine, { recursive: true });
      assert.isTrue(yield* isT3CreatedWorktree(missing, project));
      assert.isFalse(yield* isT3CreatedWorktree(mine, project));
    }).pipe(Effect.scoped, Effect.provide(workflowLayer)),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-removed-wt-" })),
        ),
      ),
    ),
  );
});
