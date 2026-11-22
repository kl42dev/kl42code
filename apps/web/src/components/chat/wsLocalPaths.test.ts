import { EnvironmentId, type FilesystemBrowseResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger, isPathSuggestionCurrent } from "../../composer-logic";
import {
  composerLocalPathItems,
  composerLocalPathQuery,
  composerPathSearchMode,
  escapeLocalPathQuery,
} from "./wsLocalPaths";

describe("composerLocalPathQuery", () => {
  it.each([
    ["/Users/me/notes", "/Users/me/notes"],
    ["/", "/"],
    ["~", "~"],
    ["~/projects/", "~/projects/"],
    ["~/Library/Application\\ Support/", "~/Library/Application Support/"],
    ["~/Application\\ ", "~/Application "],
    ["src/app.ts", null],
    ["./src", null],
    ["~other/file", null],
    ["", null],
  ] as const)("reads %j as %j", (query, expected) => {
    expect(composerLocalPathQuery(query, true)).toBe(expected);
    expect(composerLocalPathQuery(query, false)).toBeNull();
  });

  it("escapes spaces so the written query reads back as the same path", () => {
    const path = "~/Library/Application Support/";
    expect(escapeLocalPathQuery(path)).toBe("~/Library/Application\\ Support/");
    expect(composerLocalPathQuery(escapeLocalPathQuery(path), true)).toBe(path);
  });
});

describe("composerPathSearchMode", () => {
  it.each([
    ["a workspace query", null, false, false, "workspace"],
    ["a host path on this computer", "/Users", true, false, "local"],
    ["a host path while the host ID loads", "/Users", false, false, "pending"],
    ["a host path on another computer", "/Users", false, true, "workspace"],
  ] as const)("routes %s", (_name, localPathQuery, isLocalTarget, settled, expected) => {
    expect(
      composerPathSearchMode({ localPathQuery, isLocalTarget, hostEnvironmentIdSettled: settled }),
    ).toBe(expected);
  });
});

describe("composerLocalPathItems", () => {
  const environmentId = EnvironmentId.make("this-computer");
  const home: FilesystemBrowseResult = {
    parentPath: "/Users/me",
    entries: [
      { name: ".config", fullPath: "/Users/me/.config", kind: "directory" },
      { name: ".zshrc", fullPath: "/Users/me/.zshrc", kind: "file" },
      { name: "Application Support", fullPath: "/Users/me/Application Support", kind: "directory" },
      { name: "Applications", fullPath: "/Users/me/Applications", kind: "directory" },
      { name: "plan.md", fullPath: "/Users/me/plan.md", kind: "file" },
      // Servers without `includeFiles` list folders only, without a kind.
      { name: "pictures", fullPath: "/Users/me/pictures" },
    ],
  };
  const itemsFor = (query: string) =>
    composerLocalPathItems({ result: home, environmentId, cwd: "/repo", query }).map(
      (item) => item.type === "path" && [item.label, item.pathKind, item.local?.openQuery],
    );

  it.each([
    [
      "~/",
      [
        ["Use this folder", "directory", null],
        ["Application Support", "directory", "~/Application\\ Support/"],
        ["Applications", "directory", "~/Applications/"],
        ["plan.md", "file", null],
        ["pictures", "directory", "~/pictures/"],
      ],
    ],
    [
      "~",
      [
        ["Use this folder", "directory", null],
        ["Application Support", "directory", "~/Application\\ Support/"],
        ["Applications", "directory", "~/Applications/"],
        ["plan.md", "file", null],
        ["pictures", "directory", "~/pictures/"],
      ],
    ],
    [
      "~/.",
      [
        [".zshrc", "file", null],
        [".config", "directory", "~/.config/"],
        ["plan.md", "file", null],
      ],
    ],
    ["~/Application\\ ", [["Application Support", "directory", "~/Application\\ Support/"]]],
    [
      "~/p",
      [
        ["plan.md", "file", null],
        ["pictures", "directory", "~/pictures/"],
        ["Applications", "directory", "~/Applications/"],
        ["Application Support", "directory", "~/Application\\ Support/"],
      ],
    ],
  ] as const)("lists %j", (query, expected) => {
    expect(itemsFor(query)).toEqual(expected);
  });

  it("keeps browsed entries selectable for the live escaped @ query", () => {
    const query = "~/Library/Application\\ ";
    const [first] = composerLocalPathItems({ result: home, environmentId, cwd: "/repo", query });
    const prompt = `see @${query}`;
    expect(
      first?.type === "path" &&
        isPathSuggestionCurrent(
          first,
          detectComposerTrigger(prompt, prompt.length),
          environmentId,
          "/repo",
          "local",
        ),
    ).toBe(true);
  });
});
