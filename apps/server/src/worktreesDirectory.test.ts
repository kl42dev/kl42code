import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeNestedWorktrees } from "./worktreesDirectory.ts";

it.effect("counts a registered worktree that exists but cannot be resolved as nested", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const nestedWorktrees = yield* makeNestedWorktrees;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "nested-worktrees-" });
    const parent = path.join(base, "parent");
    const locked = path.join(base, "locked");
    yield* fs.makeDirectory(parent);
    yield* fs.makeDirectory(path.join(locked, "worktree"), { recursive: true });
    yield* fs.chmod(locked, 0o000);
    yield* Effect.addFinalizer(() => fs.chmod(locked, 0o755).pipe(Effect.ignore));
    const registered = [
      path.join(locked, "worktree"),
      path.join(base, "missing"),
      path.join(base, "sibling"),
    ];
    yield* fs.makeDirectory(path.join(base, "sibling"));
    assert.deepEqual(yield* nestedWorktrees(parent, registered), [path.join(locked, "worktree")]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
