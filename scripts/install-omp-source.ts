// @effect-diagnostics nodeBuiltinImport:off - Git initialization uses only Node built-ins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

function gitOutput(...args: ReadonlyArray<string>) {
  // oxlint-disable-next-line t3code/no-raw-git-process -- Maintainer OMP submodule installer outside T3 runtime.
  return NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function git(...args: ReadonlyArray<string>) {
  // oxlint-disable-next-line t3code/no-raw-git-process -- Maintainer OMP submodule installer outside T3 runtime.
  const result = NodeChildProcess.spawnSync("git", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const source = gitOutput("config", "--blob", ":.gitmodules", "--get", "submodule.omp.url");
const pin = /^160000 ([0-9a-f]+) 0\tomp$/.exec(gitOutput("ls-files", "--stage", "--", "omp"))?.[1];
if (!pin) throw new Error("The Git index must contain an OMP submodule commit.");

const cachedGitDir = gitOutput("rev-parse", "--path-format=absolute", "--git-path", "modules/omp");
const existingCheckout = NodeFS.existsSync("omp/.git");
// A deinitialized submodule can reuse a Git directory that still has an old origin.
const existingRepo = existingCheckout
  ? ["-C", "omp"]
  : NodeFS.existsSync(cachedGitDir)
    ? ["--git-dir", cachedGitDir]
    : undefined;

if (existingRepo) {
  // oxlint-disable-next-line t3code/no-raw-git-process -- Maintainer OMP submodule installer outside T3 runtime.
  const check = NodeChildProcess.spawnSync(
    "git",
    [...existingRepo, "cat-file", "-e", `${pin}^{commit}`],
    {
      stdio: "ignore",
    },
  );
  if (check.error) throw check.error;
  if (check.status !== 0)
    git(...existingRepo, "fetch", "--no-tags", "--no-recurse-submodules", "--", source, pin);
}

if (existingCheckout) {
  // oxlint-disable-next-line t3code/no-raw-git-process -- Maintainer OMP submodule installer outside T3 runtime.
  const head = NodeChildProcess.spawnSync(
    "git",
    ["-C", "omp", "rev-parse", "--quiet", "--verify", "HEAD"],
    { stdio: "ignore" },
  );
  if (head.error) throw head.error;
  if (head.status === 1) {
    // Submodule update requires a current revision even after fetching the pin.
    git("-C", "omp", "checkout", "--detach", "--no-overwrite-ignore", pin);
    process.exit(0);
  }
}

git(
  "-c",
  "submodule.omp.active=true",
  "-c",
  `submodule.omp.url=${source}`,
  "submodule",
  "update",
  "--checkout",
  ...(existingRepo ? ["--no-fetch"] : []),
  "--",
  "omp",
);
