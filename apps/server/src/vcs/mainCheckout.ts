import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The Git directory a `<directory>/.git` file names, or null when the text is not one. */
export function parseGitFile(text: string, directory: string, path: Path.Path): string | null {
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  return target === undefined ? null : path.resolve(directory, target);
}

/** The real Git directory `<directory>/.git` stands for (a directory or a `gitdir:` file). */
export const makeReadGitEntry = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("readGitEntry")(function* (directory: string) {
    const gitPath = path.join(directory, ".git");
    const info = yield* fileSystem.stat(gitPath).pipe(Effect.orElseSucceed(() => null));
    if (info === null) return null;
    const target =
      info.type === "Directory"
        ? gitPath
        : parseGitFile(
            yield* fileSystem.readFileString(gitPath).pipe(Effect.orElseSucceed(() => "")),
            directory,
            path,
          );
    return target === null
      ? null
      : yield* fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  });
});

/**
 * The main checkout seen from `checkout`: a submodule's plain `core.worktree`, or the ancestor or
 * known checkout whose `.git` stands for `commonDir`. A `.git` name alone proves nothing (a
 * separate git dir can be called `.git`), so null means unknown, as for a bare repository.
 */
export const resolveMainCheckout = Effect.fn("resolveMainCheckout")(function* <E, R>(input: {
  readonly path: Path.Path;
  /** Real path of the repository's common Git directory. */
  readonly commonDir: string;
  readonly config: string;
  readonly checkout: string;
  readonly knownCheckouts?: ReadonlyArray<string>;
  /** The real Git directory `<directory>/.git` stands for, else null. */
  readonly readGitEntry: (directory: string) => Effect.Effect<string | null, E, R>;
}) {
  const { path, commonDir } = input;
  // Quoted or commented values need Git's config parser; treat them as unknown.
  const coreWorktree = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(input.config)?.[1];
  if (coreWorktree !== undefined && !/["\\#;]/.test(coreWorktree))
    return path.resolve(commonDir, coreWorktree);
  const ancestors: string[] = [];
  for (let directory = input.checkout; ; directory = path.dirname(directory)) {
    ancestors.push(directory);
    if (path.dirname(directory) === directory) break;
  }
  for (const directory of [...ancestors, ...(input.knownCheckouts ?? [])]) {
    if ((yield* input.readGitEntry(directory)) === commonDir) return directory;
  }
  return null;
});
