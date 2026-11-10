import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";

/**
 * `t3.json` is repository content, so its location must stay a relative folder inside the
 * checkout: no absolute paths, `~`, `..`, backslashes, the root itself, or Git metadata.
 * Returns the normalized relative path, or null when the setting is not allowed.
 */
export function projectWorktreesDirectoryRelativePath(setting: string, path: Path.Path) {
  if (
    setting.trim() !== setting ||
    setting === "" ||
    setting.startsWith("~") ||
    setting.includes("\\") ||
    path.isAbsolute(setting) ||
    /^[A-Za-z]:/.test(setting)
  )
    return null;
  const segments = setting.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git")
  )
    return null;
  return segments.join(path.sep);
}

/**
 * The configured worktree folder of the repository whose main checkout is `mainCheckout`:
 * undefined when `t3.json` does not set one, null when the value is not allowed or the folder
 * goes through a symlink. The result is a real path, so a checkout opened through a symlinked
 * path resolves to the same folder.
 */
export const makeReadProjectWorktreesDirectory = Effect.gen(function* () {
  const loader = yield* T3ProjectFileLoader.make;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  // Nearest real ancestor plus the components that do not exist yet.
  const realLocation = (target: string): Effect.Effect<string> =>
    fs.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : realLocation(parent).pipe(Effect.map((real) => path.join(real, path.basename(target))));
      }),
    );
  return Effect.fn("worktreesDirectory.readProject")(function* (mainCheckout: string) {
    const config = yield* loader.load(mainCheckout);
    if (Option.isNone(config) || config.value.worktreesDirectory === undefined) return undefined;
    const relative = projectWorktreesDirectoryRelativePath(config.value.worktreesDirectory, path);
    if (relative === null) return null;
    const realRoot = yield* realLocation(mainCheckout);
    const directory = path.join(realRoot, relative);
    return (yield* realLocation(directory)) === directory ? directory : null;
  });
});
