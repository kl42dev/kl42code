import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger, isPathSuggestionCurrent } from "../../composer-logic";
import { composerLocalPathItems, composerLocalPathQuery } from "./wsLocalPaths";

describe("composerLocalPathQuery", () => {
  it.each([
    ["/Users/me/notes", "/Users/me/notes"],
    ["/", "/"],
    ["~", "~"],
    ["~/projects/", "~/projects/"],
    ["src/app.ts", null],
    ["./src", null],
    ["~other/file", null],
    ["", null],
  ] as const)("reads %j as %j", (query, expected) => {
    expect(composerLocalPathQuery(query, true)).toBe(expected);
    expect(composerLocalPathQuery(query, false)).toBeNull();
  });
});

describe("composerLocalPathItems", () => {
  const environmentId = EnvironmentId.make("this-computer");

  it("offers browsed host entries that stay selectable for the live @ query", () => {
    const items = composerLocalPathItems({
      result: {
        parentPath: "/Users/me",
        entries: [
          { name: "projects", fullPath: "/Users/me/projects", kind: "directory" },
          { name: "plan.md", fullPath: "/Users/me/plan.md", kind: "file" },
          // Servers without `includeFiles` list folders only, without a kind.
          { name: "pictures", fullPath: "/Users/me/pictures" },
        ],
      },
      environmentId,
      cwd: "/repo",
      query: "~/p",
    });

    expect(items.map((item) => item.type === "path" && [item.path, item.pathKind])).toEqual([
      ["/Users/me/projects", "directory"],
      ["/Users/me/plan.md", "file"],
      ["/Users/me/pictures", "directory"],
    ]);
    const [first] = items;
    expect(
      first?.type === "path" &&
        isPathSuggestionCurrent(
          first.searchTarget,
          detectComposerTrigger("see @~/p", 8),
          environmentId,
          "/repo",
        ),
    ).toBe(true);
  });
});
