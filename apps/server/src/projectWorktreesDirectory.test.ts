import { expect, describe } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  makeReadProjectWorktreesDirectory,
  projectWorktreesDirectoryRelativePath,
} from "./projectWorktreesDirectory.ts";

describe("project worktree locations", () => {
  it.effect("accepts only folders inside the project", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      for (const [setting, expected] of [
        [".wt", ".wt"],
        [".wt/", ".wt"],
        ["./nested/wt", path.join("nested", "wt")],
        ["/elsewhere/wt", null],
        ["C:/elsewhere", null],
        [".", null],
        ["", null],
        [" .wt", null],
        ["..", null],
        ["nested/../wt", null],
        ["/", null],
        ["~/wt", null],
        [".git/wt", null],
        ["nested/.GIT", null],
        ["nested\\wt", null],
      ] as const)
        expect(projectWorktreesDirectoryRelativePath(setting, path), setting).toBe(expected);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves the same real folder through a symlinked project path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The temporary directory itself may sit behind a symlink, as on macOS.
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "project-wt-" });
      const project = path.join(base, "project");
      yield* fs.makeDirectory(project);
      yield* fs.writeFileString(path.join(project, "t3.json"), '{"worktreesDirectory":".wt"}');
      const link = path.join(base, "link");
      yield* fs.symlink(project, link);
      const read = yield* makeReadProjectWorktreesDirectory;
      const expected = path.join(yield* fs.realPath(project), ".wt");
      expect(yield* read(project)).toBe(expected);
      expect(yield* read(link)).toBe(expected);

      const outside = path.join(base, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.symlink(outside, path.join(project, ".wt"));
      expect(yield* read(project)).toBeNull();
      yield* fs.writeFileString(path.join(project, "t3.json"), "{}");
      expect(yield* read(project)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
