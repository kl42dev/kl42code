import { expect, it } from "vite-plus/test";

import { turnDiffAccessibilityLabel } from "./turnDiffAccessibilityLabel.logic";

it.each([
  { count: 1, folders: null, label: "Review 1 file changed" },
  { count: 201, folders: "Design, Docs", label: "Review 201 files changed in Design, Docs" },
])("names $count changed binary files without line totals", ({ count, folders, label }) => {
  expect(
    turnDiffAccessibilityLabel({ count, additions: 0, deletions: 0, allBinary: true }, folders),
  ).toBe(label);
});
