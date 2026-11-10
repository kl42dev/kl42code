import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";

/** The Git directory a `<directory>/.git` file names, or null when the text is not one. */
export function parseGitFile(text: string, directory: string, path: Path.Path): string | null {
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  return target === undefined ? null : path.resolve(directory, target);
}

/**
 * The main checkout seen from `checkout`: the parent of a `.git` directory, a submodule's
 * `core.worktree`, or, for a separate git dir (which records nothing), an ancestor or known
 * checkout whose `.git` file names `commonDir`. Null for a bare repository.
 */
export const resolveMainCheckout = Effect.fn("resolveMainCheckout")(function* <E, R>(input: {
  readonly path: Path.Path;
  readonly commonDir: string;
  readonly config: string;
  readonly checkout: string;
  readonly knownCheckouts?: ReadonlyArray<string>;
  /** The resolved target of `<directory>/.git` when it is a `gitdir:` file, else null. */
  readonly readGitFile: (directory: string) => Effect.Effect<string | null, E, R>;
}) {
  const { path, commonDir } = input;
  if (path.basename(commonDir) === ".git") return path.dirname(commonDir);
  const coreWorktree = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(input.config)?.[1];
  if (coreWorktree !== undefined) return path.resolve(commonDir, coreWorktree);
  const ancestors: string[] = [];
  for (let directory = input.checkout; ; directory = path.dirname(directory)) {
    ancestors.push(directory);
    if (path.dirname(directory) === directory) break;
  }
  for (const directory of [...ancestors, ...(input.knownCheckouts ?? [])]) {
    if ((yield* input.readGitFile(directory)) === path.resolve(commonDir)) return directory;
  }
  return null;
});
