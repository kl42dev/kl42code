export function allFilesBinary(
  files: readonly { path?: string; binary?: boolean; additions?: number; deletions?: number }[],
  loadedFiles?: ReadonlyArray<{ readonly path: string; readonly binary?: boolean }>,
): boolean {
  if (!loadedFiles?.length) return files.length > 0 && files.every((file) => file.binary === true);
  const loaded = new Map<string | undefined, boolean>();
  for (const { path, binary } of loadedFiles) {
    loaded.set(path, binary === true && loaded.get(path) !== false);
  }
  return (
    files.length > 0 &&
    files.every(
      ({ path, binary, additions, deletions }) =>
        binary ?? (additions === 0 && deletions === 0 && loaded.get(path) === true),
    )
  );
}

export function binaryGitPatchFileIndices(patch: string, fileCount: number): ReadonlySet<number> {
  const indices = new Set<number>();
  let index = -1;
  let inHeader = false;
  for (const [, line] of patch.matchAll(
    /(?:^|\n)(diff --git |@@|Binary files [^\n]+ differ(?=\r?\n|\r?$)|GIT binary patch(?=\r?\n|\r?$))/g,
  )) {
    if (line === "diff --git ") {
      index++;
      inHeader = true;
    } else if (line === "@@") {
      inHeader = false;
    } else if (inHeader) {
      indices.add(index);
    }
  }
  // Only align by index when the renderer accounted for every Git file header.
  return index + 1 === fileCount ? indices : new Set();
}

export function splitDiffPaths(paths: Iterable<string>): ReadonlySet<string> {
  const seen = new Set<string>();
  const split = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) split.add(path);
    else seen.add(path);
  }
  return split;
}
