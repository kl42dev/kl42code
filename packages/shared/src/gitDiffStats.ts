export function allFilesBinary(files: ReadonlyArray<{ readonly binary?: boolean }>): boolean {
  return files.length > 0 && files.every((file) => file.binary === true);
}

export function sumDisplayedDiffCounts(
  rows: Iterable<{ readonly additions: number; readonly deletions: number } | null>,
) {
  let total: { additions: number; deletions: number } | null = null;
  for (const row of rows) {
    if (row === null) continue;
    total ??= { additions: 0, deletions: 0 };
    total.additions += row.additions;
    total.deletions += row.deletions;
  }
  return total;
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
