// @effect-diagnostics nodeBuiltinImport:off - verifies generated scripts against real filesystem and subprocess boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { generateProjectSetupScript } from "./projectSetupScript.ts";

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 setup "));
  const source = NodePath.join(root, "source project");
  const worktree = NodePath.join(root, "new worktree");
  NodeFS.mkdirSync(source);
  NodeFS.mkdirSync(worktree);
  return {
    source,
    worktree,
    run(
      envFiles: readonly { path: string; required: boolean }[],
      command = "",
      projectRoot: string | null = source,
      nodeArgs: readonly string[] = [],
    ) {
      const script = NodePath.join(root, "setup.mjs");
      NodeFS.writeFileSync(script, generateProjectSetupScript({ command, envFiles }));
      return NodeChildProcess.spawnSync(process.execPath, [...nodeArgs, script], {
        cwd: worktree,
        env: {
          PATH: process.env.PATH,
          ...(projectRoot ? { T3CODE_PROJECT_ROOT: projectRoot } : {}),
        },
        encoding: "utf8",
      });
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const selected = [{ path: ".env.local", required: true }];

describe("generated project setup script", () => {
  it("links only selected files before running the command in the worktree and can rerun", () => {
    using f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.source, ".env.local"), "SYNTHETIC_SECRET=do-not-print");
    NodeFS.writeFileSync(NodePath.join(f.source, ".env.other"), "UNSELECTED=1");
    NodeFS.writeFileSync(
      NodePath.join(f.worktree, "verify.mjs"),
      'import { lstatSync, writeFileSync } from "node:fs"; if (!lstatSync(".env.local").isSymbolicLink()) process.exit(9); writeFileSync("installed", process.cwd());',
    );
    const command = `"${process.execPath}" verify.mjs`;
    const result = f.run(selected, command);
    expect(result.status, result.stderr).toBe(0);
    expect(NodeFS.realpathSync(NodePath.join(f.worktree, ".env.local"))).toBe(
      NodeFS.realpathSync(NodePath.join(f.source, ".env.local")),
    );
    expect(NodeFS.existsSync(NodePath.join(f.worktree, ".env.other"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(f.worktree, "installed"), "utf8")).toBe(
      NodeFS.realpathSync(f.worktree),
    );
    expect(result.stdout + result.stderr).not.toContain("do-not-print");
    expect(f.run(selected, command).status).toBe(0);
  });

  it("preserves a real destination file and reports it", () => {
    using f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.source, ".env.local"), "SOURCE=1");
    NodeFS.writeFileSync(NodePath.join(f.worktree, ".env.local"), "LOCAL=2");
    const result = f.run(selected);
    expect(result.status, result.stderr).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(f.worktree, ".env.local"), "utf8")).toBe("LOCAL=2");
    expect(result.stdout).toMatch(/preserv/i);
  });

  it("refuses a conflicting destination symlink without replacing it", () => {
    using f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.source, ".env.local"), "SOURCE=1");
    NodeFS.writeFileSync(NodePath.join(f.worktree, "other"), "LOCAL=2");
    NodeFS.symlinkSync(
      NodePath.join(f.worktree, "other"),
      NodePath.join(f.worktree, ".env.local"),
      "file",
    );
    const result = f.run(selected);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/conflict/i);
    expect(NodeFS.realpathSync(NodePath.join(f.worktree, ".env.local"))).toBe(
      NodeFS.realpathSync(NodePath.join(f.worktree, "other")),
    );
  });

  it.each([true, false])("handles missing files according to required=%s", (required) => {
    using f = fixture();
    NodeFS.writeFileSync(
      NodePath.join(f.worktree, "install.mjs"),
      'import { writeFileSync } from "node:fs"; writeFileSync("installed", "done");',
    );
    const result = f.run([{ path: ".env.local", required }], `"${process.execPath}" install.mjs`);
    expect(result.status).toBe(required ? 1 : 0);
    expect(NodeFS.existsSync(NodePath.join(f.worktree, "installed"))).toBe(!required);
    expect(NodeFS.existsSync(NodePath.join(f.worktree, ".env.local"))).toBe(false);
    expect(result.stdout + result.stderr).toMatch(required ? /required/i : /skip/i);
  });

  it.each([
    "../escape",
    "/tmp/escape",
    "nested/../../escape",
    "C:\\escape",
    "nested\\..\\escape",
    "",
    ".",
    "nested//file",
  ])("rejects unsafe path %j", (path) => {
    using f = fixture();
    expect(() => f.run([{ path, required: false }])).toThrow(/path/i);
  });

  it.each(["source", "worktree"] as const)("rejects parent symlink escapes in %s", (side) => {
    using f = fixture();
    const other = side === "source" ? f.worktree : f.source;
    NodeFS.writeFileSync(NodePath.join(other, ".env.local"), "SYNTHETIC=1");
    if (side === "worktree") {
      NodeFS.mkdirSync(NodePath.join(f.source, "nested"));
      NodeFS.writeFileSync(NodePath.join(f.source, "nested", ".env.local"), "SOURCE=1");
    }
    NodeFS.symlinkSync(other, NodePath.join(f[side], "nested"), "dir");
    const result = f.run([{ path: "nested/.env.local", required: true }]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/outside|escape/i);
    expect(NodeFS.readFileSync(NodePath.join(other, ".env.local"), "utf8")).toBe("SYNTHETIC=1");
  });

  it.each(["directory", "symlink"])("refuses a %s as an environment source", (kind) => {
    using f = fixture();
    if (kind === "directory") NodeFS.mkdirSync(NodePath.join(f.source, ".env.local"));
    else NodeFS.symlinkSync(f.worktree, NodePath.join(f.source, ".env.local"), "dir");
    const result = f.run(selected);
    expect(result.status).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(f.worktree, ".env.local"))).toBe(false);
  });

  it("creates nested destination directories and links names with spaces", () => {
    using f = fixture();
    NodeFS.mkdirSync(NodePath.join(f.source, "nested folder"));
    NodeFS.writeFileSync(NodePath.join(f.source, "nested folder", ".env local"), "SYNTHETIC=1");
    const result = f.run([{ path: "nested folder/.env local", required: true }]);
    expect(result.status, result.stderr).toBe(0);
    expect(
      NodeFS.lstatSync(NodePath.join(f.worktree, "nested folder", ".env local")).isSymbolicLink(),
    ).toBe(true);
  });

  it("reports Windows symlink permissions without copying the environment file", () => {
    using f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.source, ".env.local"), "SYNTHETIC=1");
    const preload =
      'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; fs.symlinkSync = () => { throw Object.assign(new Error("permission denied"), { code: "EPERM" }); }; syncBuiltinESMExports(); Object.defineProperty(process, "platform", { value: "win32" });';
    const result = f.run(selected, "", f.source, [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Windows Developer Mode/);
    expect(NodeFS.existsSync(NodePath.join(f.worktree, ".env.local"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(f.source, ".env.local"), "utf8")).toBe("SYNTHETIC=1");
  });

  it("fails without the project root and propagates a failed install", () => {
    using f = fixture();
    const missingRoot = f.run(selected, "", null);
    expect(missingRoot.status).toBe(1);
    expect(missingRoot.stderr).toContain("T3CODE_PROJECT_ROOT");
    NodeFS.writeFileSync(NodePath.join(f.worktree, "fail.mjs"), "process.exit(17);");
    expect(f.run([], `"${process.execPath}" fail.mjs`).status).toBe(17);
  });
});
