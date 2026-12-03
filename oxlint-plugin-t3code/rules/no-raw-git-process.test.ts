import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-git-process");

describe("t3code/no-raw-git-process", () => {
  rule.valid(
    "allows GitProcess calls",
    `
      export const runStatus = (gitProcess: { run: (input: unknown) => unknown }, cwd: string) =>
        gitProcess.run({
          operation: "status",
          executionClass: "automatic",
          cwd,
          args: ["status", "--short"],
        });
    `,
  );

  rule.valid(
    "allows non-git executables across ChildProcess, node:child_process, and runners",
    `
      import * as NodeChildProcess from "node:child_process";
      import * as ChildProcess from "effect/process/ChildProcess";
      import { resolveSpawnCommand } from "@t3tools/shared/shell";

      export const a = ChildProcess.make("gh", ["pr", "list"]);
      export const b = NodeChildProcess.execFileSync("/usr/bin/xcrun", ["--find", "git"]);
      export const c = NodeChildProcess.spawn("git-lfs", ["version"]);
      export const d = resolveSpawnCommand("gh", ["auth", "status"]);
      export const e = (runner: { run: (input: { command: string; args: string[] }) => unknown }) =>
        runner.run({ command: "fj", args: ["pr", "list"] });
    `,
  );

  rule.valid(
    "allows error constructors and non-run metadata objects naming git",
    `
      class GitCommandError {
        constructor(_input: { command: string; detail: string }) {}
      }

      export const err = new GitCommandError({ command: "git", detail: "failed" });
    `,
  );

  rule.invalid(
    "reports Effect ChildProcess.make with git literal",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      export const cmd = ChildProcess.make("git", ["status"]);
    `,
    (output) => {
      assert.match(output, /apps\/server\/src\/vcs\/GitProcess\.ts/);
    },
  );

  rule.invalid(
    "reports Effect ChildProcess.make with absolute or Windows git executable",
    `
      import { ChildProcess } from "effect/process";

      export const cmd = ChildProcess.make("C:\\\\Program Files\\\\Git\\\\cmd\\\\git.exe", ["rev-parse", "HEAD"]);
    `,
  );

  rule.invalid(
    "reports Effect ChildProcess.make tagged template starting with git",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      export const cmd = (cwd: string) => ChildProcess.make\`git -C \${cwd} status\`;
    `,
  );

  rule.invalid(
    "reports Effect ChildProcess.make shell wrapper invoking git",
    `
      import { make as makeProcess } from "effect/process/ChildProcess";

      export const cmd = makeProcess("/bin/sh", ["-c", "git status --short"]);
    `,
  );

  rule.invalid(
    "reports node:child_process namespace execFile with git",
    `
      import * as NodeChildProcess from "node:child_process";

      export const out = NodeChildProcess.execFileSync("/usr/bin/git", ["status"]);
    `,
  );

  rule.invalid(
    "reports node:child_process named execSync with git shell command",
    `
      import { execSync } from "node:child_process";

      export const out = execSync("LC_ALL=C git rev-parse HEAD");
    `,
  );

  rule.invalid(
    "reports CommonJS require('node:child_process') spawn with git",
    `
      const { spawn } = require("node:child_process");

      export const child = spawn("git", ["diff"]);
    `,
  );

  rule.invalid(
    "reports const-bound git executable passed to ChildProcess.make",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      const GIT_BIN = "git";
      export const cmd = ChildProcess.make(GIT_BIN, ["status"]);
    `,
  );

  rule.invalid(
    "reports runner .run({ command: 'git', ... }) bypasses",
    `
      export const run = (vcsProcess: { run: (input: { command: string; args: string[] }) => unknown }) =>
        vcsProcess.run({ command: "git", args: ["status"] });
    `,
  );

  rule.invalid(
    "reports resolveSpawnCommand('git', ...) outside GitProcess",
    `
      import { resolveSpawnCommand } from "@t3tools/shared/shell";

      export const resolved = resolveSpawnCommand("git", ["status"]);
    `,
  );
});
