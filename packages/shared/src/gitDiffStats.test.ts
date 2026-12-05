import { expect, it } from "vite-plus/test";

import { binaryGitPatchFileIndices } from "./gitDiffStats.ts";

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
