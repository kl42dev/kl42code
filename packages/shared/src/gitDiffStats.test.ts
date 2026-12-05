import { expect, it } from "vite-plus/test";

import { allFilesBinary, binaryGitPatchFileIndices } from "./gitDiffStats.ts";

it("classifies only LF-delimited patch headers before the first hunk", () => {
  const patch = [
    "diff --git a/notes.txt b/notes.txt",
    "@@ -0,0 +1 @@",
    "+Format notes\u2028GIT binary patch",
    "diff --git a/report.doc b/report.doc",
    "Binary files a/report.doc and b/report.doc differ",
  ].join("\n");

  expect([...binaryGitPatchFileIndices(patch, 2)]).toEqual([1]);
});

it("combines legacy path statistics with positive evidence from loaded patches", () => {
  const stat = { path: "report.doc", additions: 0, deletions: 0 };
  const binary = { path: stat.path, binary: true };
  expect(allFilesBinary([stat], [binary])).toBe(true);
  expect(allFilesBinary([stat, { ...stat, path: "pending.doc" }], [binary])).toBe(false);
  expect(allFilesBinary([stat], [binary, { path: stat.path }])).toBe(false);
  expect(allFilesBinary([stat], [{ ...binary, path: "other.doc" }])).toBe(false);
  const refreshed = { path: "-leading.txt", additions: 2, deletions: 1 };
  expect(allFilesBinary([refreshed], [{ path: refreshed.path, binary: true }])).toBe(false);
  expect(allFilesBinary([{ ...stat, binary: false }], [binary])).toBe(false);
});
