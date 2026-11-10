import { expect, describe } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveProjectWorktreesDirectory } from "./projectWorktreesDirectory.ts";

describe("project worktree locations", () => {
  it.effect("resolves relative and absolute directories and rejects unsafe locations", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      for (const [setting, expected] of [
        [".wt", "/project/.wt"],
        ["./nested/wt", "/project/nested/wt"],
        ["/elsewhere/wt", "/elsewhere/wt"],
        [".", null],
        ["", null],
        ["..", null],
        ["nested/../wt", null],
        ["/", null],
        ["/project", null],
        ["~/wt", null],
        [".git/wt", null],
        ["nested\\wt", null],
      ] as const)
        expect(resolveProjectWorktreesDirectory(setting, "/project", path)).toBe(expected);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
