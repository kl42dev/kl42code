import { expect, it } from "vite-plus/test";

import { binaryGitPatchFileIndices, sumDisplayedDiffCounts } from "./gitDiffStats.ts";
import reviewHeaderFixtures from "./testing/reviewHeaderFixtures.json" with { type: "json" };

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

it.each([
  ...reviewHeaderFixtures.cases,
  { name: "no displayed rows", webRows: [], web: null, mobileRows: null, mobile: null },
])("sums the recorded file rows for $name", (example) => {
  for (const [runs, expected] of [
    [example.webRows, example.web],
    [example.mobileRows, example.mobile],
  ] as const) {
    if (runs === null) continue;
    const rows = runs.flatMap(({ count, counts }) =>
      Array.from({ length: count }, () =>
        counts === null ? null : { additions: counts[0]!, deletions: counts[1]! },
      ),
    );
    const total = sumDisplayedDiffCounts(rows);
    expect(total === null).toBe(rows.every((row) => row === null));
    expect(total === null ? null : [total.additions, total.deletions]).toEqual(expected);
  }
});
