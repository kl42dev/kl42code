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
      assert.match(output, /packages\/shared\/src\/GitProcess\.ts/);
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

  rule.valid(
    "allows local helper invoked with a non-git executable",
    `
      import { execFile } from "node:child_process";

      const runTool = (bin: string, args: string[]) => execFile(bin, args);
      export const out = runTool("gh", ["pr", "list"]);
    `,
  );

  rule.valid(
    "documents non-coverage: allows later command in a shell list (not parsed beyond leading-git pattern)",
    `
      import { spawn } from "node:child_process";

      export const child = spawn("sh", ["-c", "true && git status"]);
    `,
  );

  rule.valid(
    "documents non-coverage: allows external shell script invoked by path",
    `
      import { execFile } from "node:child_process";

      export const out = execFile("./scripts/run-git.sh", []);
    `,
  );

  rule.invalid(
    "reports direct aliased execFile import with git",
    `
      import { execFile as ef } from "node:child_process";

      export const out = ef("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports literal sh -c git command via node:child_process spawn",
    `
      import { spawn } from "node:child_process";

      export const child = spawn("sh", ["-c", "git status"]);
    `,
  );

  rule.invalid(
    "reports computed executable built from same-file string literals",
    `
      import { execFile } from "node:child_process";

      const prefix = "g";
      const cmd = prefix + "it";
      export const out = execFile(cmd, ["status"]);
    `,
  );

  rule.invalid(
    "reports computed executable built from array join or path.join of literals",
    `
      import { execFile } from "node:child_process";
      import * as path from "node:path";

      const parts = ["g", "it"];
      const joined = parts.join("");
      const byPath = path.join("/usr/bin", joined);
      export const out = execFile(byPath, ["status"]);
    `,
  );

  rule.invalid(
    "reports const-bound interpolated path ending in /git",
    `
      import { execFile } from "node:child_process";

      const binDir = "/usr/bin";
      const gitBin = \`\${binDir}/git\`;
      export const out = execFile(gitBin, ["status"]);
    `,
  );

  rule.invalid(
    "reports const-bound interpolated path with dynamic prefix ending in /git",
    `
      import { execFile } from "node:child_process";

      export const run = (dir: string) => {
        const gitBin = \`\${dir}/git\`;
        return execFile(gitBin, ["status"]);
      };
    `,
  );

  rule.invalid(
    "reports local arrow helper taking the executable as an argument",
    `
      import { execFile } from "node:child_process";

      const runCmd = (bin: string, args: string[]) => execFile(bin, args);
      export const out = runCmd("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports hoisted and chained local helpers forwarding the executable argument",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      export const out = invoke("git", ["status"]);

      function invoke(exe: string, args: string[]) {
        return makeRaw(exe, args);
      }

      const makeRaw = (bin: string, args: string[]) => ChildProcess.make(bin, args);
    `,
  );

  rule.invalid(
    "reports local helper taking the executable via an object property parameter",
    `
      import { spawn } from "node:child_process";

      const runSpec = ({ command, args }: { command: string; args: string[] }) =>
        spawn(command, args);
      export const out = runSpec({ command: "git", args: ["status"] });
    `,
  );

  rule.invalid(
    "reports promisified execFile alias with git",
    `
      import { execFile } from "node:child_process";
      import { promisify } from "node:util";

      const execFileAsync = promisify(execFile);
      export const out = execFileAsync("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports namespace util.promisify and multi-hop spawn function binding chains",
    `
      import * as cp from "node:child_process";
      import * as util from "node:util";

      const cpAlias = cp;
      const ef = cpAlias.execFile;
      const runFile = util.promisify(ef);
      const runFile2 = runFile;
      export const out = runFile2("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports binding chain to Effect ChildProcess.make",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      const mk = ChildProcess.make;
      const mk2 = mk;
      export const cmd = mk2("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports local helper forwarding executable inside a nested Promise callback",
    `
      import { execFile } from "node:child_process";

      const runAsync = (bin: string, args: string[]) =>
        new Promise((resolve) => execFile(bin, args, () => resolve(undefined)));
      export const out = runAsync("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports resolveSpawnCommand('git', ...) outside GitProcess",
    `
      import { resolveSpawnCommand } from "@t3tools/shared/shell";

      export const resolved = resolveSpawnCommand("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports runner.run when literal { command: 'git', ... } is lifted into an immutable local constant",
    `
      export const run = (runner: { run: (input: { command: string; args: string[] }) => unknown }) => {
        const request = { command: "git", args: ["status"] };
        return runner.run(request);
      };
    `,
  );

  rule.invalid(
    "reports runner.run when { command: 'git' } flows through an immutable object spread",
    `
      export const run = (runner: { run: (input: { command: string; args: string[] }) => unknown }) => {
        const base = { command: "git" };
        const request = { ...base, args: ["status"] };
        return runner.run(request);
      };
    `,
  );

  rule.invalid(
    "reports same-file immutable constant object property passed to spawn",
    `
      import * as NodeChildProcess from "node:child_process";

      const config = { bin: "git", nested: { tool: "/usr/bin/git" } };
      export const child = NodeChildProcess.spawn(config.bin, ["status"]);
    `,
  );

  rule.invalid(
    "reports nested property and destructured binding from an immutable same-file object",
    `
      import { execFile } from "node:child_process";

      const config = { nested: { bin: "/usr/bin/git" } };
      const { bin } = config.nested;
      export const out = execFile(bin, ["status"]);
    `,
  );

  rule.invalid(
    "reports local helper called with an immutable object binding carrying command: 'git'",
    `
      import { spawn } from "node:child_process";

      const runSpec = ({ command, args }: { command: string; args: string[] }) =>
        spawn(command, args);
      const spec = { command: "git", args: ["status"] };
      export const out = runSpec(spec);
    `,
  );

  rule.invalid(
    "reports spawn function stored on an immutable same-file object",
    `
      import * as NodeChildProcess from "node:child_process";

      const proc = { run: NodeChildProcess.spawn };
      export const child = proc.run("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports NodeChildProcess.spawn bound with .bind(null)",
    `
      import * as NodeChildProcess from "node:child_process";

      const boundSpawn = NodeChildProcess.spawn.bind(null);
      export const child = boundSpawn("git", ["status"]);
    `,
  );

  rule.invalid(
    "reports NodeChildProcess.spawn partially applied with .bind(null, 'git')",
    `
      import * as NodeChildProcess from "node:child_process";

      const runGit = NodeChildProcess.spawn.bind(null, "git");
      export const child = runGit(["status"]);
    `,
  );

  rule.invalid(
    "reports immediate .bind(thisArg) invocation and bound ChildProcess.make",
    `
      import * as ChildProcess from "effect/process/ChildProcess";

      const makeGit = ChildProcess.make.bind(ChildProcess, "git");
      export const cmd = makeGit(["status"]);
    `,
  );

  rule.invalid(
    "reports bound local helper forwarding git via .bind(null, 'git')",
    `
      import { execFile } from "node:child_process";

      const runCmd = (bin: string, args: string[]) => execFile(bin, args);
      const runGit = runCmd.bind(null, "git");
      export const out = runGit(["status"]);
    `,
  );

  rule.valid(
    "allows bound spawn functions invoked with non-git executables and mutated object bindings",
    `
      import * as NodeChildProcess from "node:child_process";

      const boundNode = NodeChildProcess.spawn.bind(null, "node");
      export const a = boundNode(["index.js"]);

      const mutableConfig = { bin: "git" };
      mutableConfig.bin = "gh";
      export const b = NodeChildProcess.spawn(mutableConfig.bin, ["pr", "list"]);
    `,
  );

  rule.valid(
    "documents non-coverage: allows values crossing a file boundary",
    `
      import { execFile } from "node:child_process";
      import { EXTERNAL_TOOL_BIN } from "./externalConfig.ts";

      export const out = execFile(EXTERNAL_TOOL_BIN, ["status"]);
    `,
  );
});
