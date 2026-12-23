// @effect-diagnostics nodeBuiltinImport:off
import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isGitMetadataComponent, overlay, presentsGitMetadata } from "./gitMetadataPath.ts";

describe("Git metadata paths", () => {
  it.each([
    [".git", true],
    [".GiT", true],
    ["GIT~1", true],
    [".git. ", true],
    [".git::$INDEX_ALLOCATION", true],
    [".gitignore", false],
    [".git.txt", false],
    [".github", false],
    ["git~1.txt", false],
    [" .git", false],
  ] as const)("classifies the component %s as metadata=%s", (component, expected) => {
    assert.equal(isGitMetadataComponent(component), expected);
  });

  it.each([
    [".git", true],
    ["./.GIT/config", true],
    ["sub/.git/hooks/create", true],
    ["sub/.git/../notes.txt", true],
    ["sub/.git.txt", false],
    ["file:///workspace/.git/config", false],
    ["https://example.invalid/.git/config", false],
    ["~/.git/config", false],
    ["C:/workspace/.git/config", false],
    ["C:\\workspace\\.git\\config", false],
    ["", false],
    [null, false],
  ] as const)("classifies the presented target %s as metadata=%s", (target, expected) => {
    assert.equal(presentsGitMetadata(target, null), expected);
  });

  it("ignores a non-string working directory for an ordinary path", () => {
    assert.isFalse(Reflect.apply(presentsGitMetadata, undefined, ["notes.txt", 42]));
  });

  it.each([null, undefined])("ignores nullish filesystem errors (%s)", (error) => {
    using _realpath = vi.spyOn(NodeFS.realpathSync, "native").mockImplementation(() => {
      throw error;
    });
    assert.isFalse(presentsGitMetadata("notes.txt", "/workspace"));
  });

  it("uses the deepest resolvable ancestor for paths through links", () => {
    const workspace = NodeFS.mkdtempSync(NodePath.join(process.cwd(), ".t3-git-metadata-"));
    using _workspace = {
      [Symbol.dispose]: () => NodeFS.rmSync(workspace, { recursive: true, force: true }),
    };
    const metadata = NodePath.join(workspace, "sub", ".git");
    NodeFS.mkdirSync(metadata, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(metadata, "config"), "");
    NodeFS.symlinkSync(metadata, NodePath.join(workspace, "alias"), "dir");
    NodeFS.symlinkSync(
      NodePath.join(workspace, "missing"),
      NodePath.join(metadata, "dangling"),
      "dir",
    );

    assert.isTrue(presentsGitMetadata("alias/config", workspace));
    assert.isTrue(presentsGitMetadata("alias/hooks/new-file", workspace));
    assert.isTrue(
      presentsGitMetadata("alias/hooks/new-file", NodePath.relative(process.cwd(), workspace)),
    );
    assert.isTrue(presentsGitMetadata("alias", workspace));
    assert.isTrue(presentsGitMetadata("config", NodePath.join(workspace, "alias")));
    assert.isTrue(presentsGitMetadata("alias/../.git/config", workspace));
    assert.isFalse(presentsGitMetadata("alias/../notes.txt", workspace));
    assert.isFalse(presentsGitMetadata("alias/dangling/not-present", workspace));
    assert.isFalse(presentsGitMetadata("alias/config", null));
  });
});

it.each([
  ["deny", [".git/config"], "deny"],
  ["ask", [".git/config"], "ask"],
  ["allow", [], "allow"],
  ["allow", ["README.md", ".git.txt", {}], "allow"],
  ["allow", ["", ".git/config", null], "ask"],
] as const)("overlays %s for %j with %s", (baseDecision, targets, expected) => {
  assert.equal(overlay(baseDecision, targets, null), expected);
});
