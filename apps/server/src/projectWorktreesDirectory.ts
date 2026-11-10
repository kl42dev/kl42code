import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";

export function resolveProjectWorktreesDirectory(setting: string, root: string, path: Path.Path) {
  if (
    !setting.trim() ||
    setting.startsWith("~") ||
    setting.includes("\\") ||
    setting.split("/").includes("..")
  )
    return null;
  const directory = path.resolve(root, setting);
  const relative = path.relative(directory, root);
  if (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  )
    return null;
  if (path.relative(root, directory).split(path.sep).includes(".git")) return null;
  return directory;
}

export const makeReadProjectWorktreesDirectory = Effect.gen(function* () {
  const loader = yield* T3ProjectFileLoader.make;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("worktreesDirectory.readProject")(function* (root: string) {
    const config = yield* loader.load(root);
    if (Option.isNone(config) || config.value.worktreesDirectory === undefined) return undefined;
    const directory = resolveProjectWorktreesDirectory(config.value.worktreesDirectory, root, path);
    if (directory === null) return null;
    const realLocation = (target: string): Effect.Effect<string> =>
      fs.realPath(target).pipe(
        Effect.catch(() => {
          const parent = path.dirname(target);
          return parent === target
            ? Effect.succeed(target)
            : realLocation(parent).pipe(
                Effect.map((real) => path.join(real, path.basename(target))),
              );
        }),
      );
    const realRoot = yield* realLocation(root);
    const realDirectory = yield* realLocation(directory);
    return resolveProjectWorktreesDirectory(realDirectory, realRoot, path) === null ||
      realDirectory !== directory
      ? null
      : directory;
  });
});
