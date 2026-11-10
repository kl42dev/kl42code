import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeReadGitEntry, resolveMainCheckout } from "./mainCheckout.ts";

it.effect("returns the main checkout only when its .git proves it, otherwise unknown", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readGitEntry = yield* makeReadGitEntry;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "main-checkout-" });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const git = (args: ReadonlyArray<string>) =>
      spawner
        .exitCode(ChildProcess.make("git", [...args]))
        .pipe(
          Effect.flatMap((code) =>
            Number(code) === 0 ? Effect.void : Effect.die(`git ${args.join(" ")} failed`),
          ),
        );
    const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty"];
    const plain = path.join(base, "plain");
    yield* git(["init", "-q", plain]);
    yield* git(["-C", plain, ...commit, "-m", "i"]);
    yield* git([
      "-C",
      plain,
      "worktree",
      "add",
      "-q",
      "-b",
      "nested",
      path.join(plain, ".wt", "nested"),
    ]);
    // A separate git dir that happens to be named .git, unrelated to its checkout.
    const separate = path.join(base, "repo");
    yield* fs.makeDirectory(path.join(base, "elsewhere"));
    yield* git([
      "init",
      "-q",
      "--separate-git-dir",
      path.join(base, "elsewhere", ".git"),
      separate,
    ]);
    yield* git(["-C", separate, ...commit, "-m", "i"]);
    yield* git([
      "-C",
      separate,
      "worktree",
      "add",
      "-q",
      "-b",
      "outside",
      path.join(base, "outside"),
    ]);
    const resolve = (commonDir: string, checkout: string, config = "") =>
      Effect.gen(function* () {
        return yield* resolveMainCheckout({
          path,
          commonDir: yield* fs.realPath(commonDir),
          config,
          checkout,
          readGitEntry,
        });
      });
    const separateGitDir = path.join(base, "elsewhere", ".git");
    for (const [label, result, expected] of [
      ["main checkout", yield* resolve(path.join(plain, ".git"), plain), plain],
      [
        "worktree inside it",
        yield* resolve(path.join(plain, ".git"), path.join(plain, ".wt", "nested")),
        plain,
      ],
      ["separate git dir from its checkout", yield* resolve(separateGitDir, separate), separate],
      [
        "separate git dir named .git",
        yield* resolve(separateGitDir, path.join(base, "outside")),
        null,
      ],
      [
        "plain core.worktree",
        yield* resolve(path.join(base, "elsewhere"), base, "[core]\n\tworktree = ../vendor\n"),
        path.join(yield* fs.realPath(base), "vendor"),
      ],
      [
        "quoted core.worktree",
        yield* resolve(path.join(base, "elsewhere"), base, '[core]\n\tworktree = "../ve;ndor"\n'),
        null,
      ],
    ] as const)
      assert.equal(result, expected, label);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
