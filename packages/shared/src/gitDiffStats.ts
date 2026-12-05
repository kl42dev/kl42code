export function allFilesBinary(files: ReadonlyArray<{ readonly binary?: boolean }>): boolean {
  return files.length > 0 && files.every((file) => file.binary === true);
}

export function binaryGitPatchFileIndices(patch: string, fileCount: number): ReadonlySet<number> {
  const indices = new Set<number>();
  let index = -1;
  for (const [line] of patch.matchAll(
    /^diff --git |^Binary files .+ differ\r?$|^GIT binary patch\r?$/gm,
  )) {
    if (line === "diff --git ") index++;
    else if (index >= 0) indices.add(index);
  }
  // Only align by index when the renderer accounted for every Git file header.
  return index + 1 === fileCount ? indices : new Set();
}
