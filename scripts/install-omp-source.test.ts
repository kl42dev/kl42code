// @effect-diagnostics nodeBuiltinImport:off - Exercises the install command against local Git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

type SubmoduleState =
  | "uninitialized linked worktree"
  | "linked worktree after failed automatic setup"
  | "initialized submodule"
  | "deinitialized submodule";

const root = NodePath.dirname(import.meta.dirname);
const { scripts } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"),
) as {
  scripts: { "omp:install": string };
};

function fixture(state: SubmoduleState) {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 omp source & pin "));
  const cleanup = () => NodeFS.rmSync(temp, { recursive: true, force: true });
  try {
    const emptyConfig = NodePath.join(temp, "empty.gitconfig");
    NodeFS.writeFileSync(emptyConfig, "");
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
      ),
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
    const options = { encoding: "utf8", env } as const;
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        { ...options, cwd, stdio: "pipe" },
      ).trim();
    const write = (file: string, content: string) => NodeFS.writeFileSync(file, content);
    const publicRepo = NodePath.join(temp, "old public");
    const privateRepo = NodePath.join(temp, "new private");
    const publicUrl = NodeURL.pathToFileURL(publicRepo).href;
    const privateUrl = NodeURL.pathToFileURL(privateRepo).href;
    const t3 = NodePath.join(temp, "t3");

    for (const repo of [publicRepo, t3]) {
      NodeFS.mkdirSync(repo);
      git(repo, "init", "--initial-branch=main");
    }
    write(NodePath.join(publicRepo, "revision.txt"), "previous\n");
    write(NodePath.join(publicRepo, "local.txt"), "original\n");
    git(publicRepo, "add", ".");
    git(publicRepo, "commit", "-m", "Previous OMP");
    const oldPin = git(publicRepo, "rev-parse", "HEAD");
    git(temp, "clone", publicUrl, privateRepo);
    write(NodePath.join(privateRepo, "revision.txt"), "pinned\n");
    git(privateRepo, "commit", "-am", "Pinned OMP");
    const pin = git(privateRepo, "rev-parse", "HEAD");
    write(NodePath.join(privateRepo, "revision.txt"), "newer\n");
    git(privateRepo, "commit", "-am", "Newer OMP");

    git(
      t3,
      "remote",
      "add",
      "origin",
      NodeURL.pathToFileURL(NodePath.join(temp, "unrelated")).href,
    );
    git(t3, "submodule", "add", publicUrl, "omp");
    git(t3, "config", "-f", ".gitmodules", "submodule.omp.url", privateUrl);
    git(t3, "add", ".gitmodules");
    git(t3, "commit", "-m", "Record OMP source change");
    let checkout = t3;
    if (
      state === "uninitialized linked worktree" ||
      state === "linked worktree after failed automatic setup"
    ) {
      checkout = NodePath.join(temp, "linked");
      git(t3, "worktree", "add", "--detach", checkout, "HEAD");
    } else if (state === "deinitialized submodule") {
      git(t3, "submodule", "deinit", "--", "omp");
      git(t3, "config", "submodule.omp.url", publicUrl);
    }
    git(checkout, "update-index", "--cacheinfo", `160000,${pin},omp`);
    git(checkout, "config", "-f", ".gitmodules", "submodule.omp.url", publicUrl);

    const omp = NodePath.join(checkout, "omp");
    if (state === "linked worktree after failed automatic setup") {
      git(publicRepo, "symbolic-ref", "HEAD", "refs/heads/unpublished-default");
      expect(() =>
        git(checkout, "submodule", "update", "--init", "--checkout", "--", "omp"),
      ).toThrow("not our ref");
      expect(NodeFS.readdirSync(omp)).toEqual([".git"]);
      expect(() => git(omp, "rev-parse", "--verify", "HEAD")).toThrow();
    }
    const config = NodePath.join(t3, ".git", "config");
    return {
      omp,
      oldPin,
      pin,
      publicUrl,
      privateUrl,
      headPin: () => git(checkout, "rev-parse", "HEAD:omp"),
      indexPin: () => git(checkout, "rev-parse", ":omp"),
      sharedConfig: () => NodeFS.readFileSync(config, "utf8"),
      workingGitmodules: () => NodeFS.readFileSync(NodePath.join(checkout, ".gitmodules"), "utf8"),
      ompGit: (...args: ReadonlyArray<string>) => git(omp, ...args),
      installSource() {
        const [sourceStep] = scripts["omp:install"].split(" && ");
        const [command, ...args] = sourceStep!.split(" ");
        return NodeChildProcess.spawnSync(
          command === "node" ? process.execPath : command!,
          command === "node" ? [NodePath.resolve(root, args[0]!), ...args.slice(1)] : args,
          { ...options, cwd: checkout },
        );
      },
      [Symbol.dispose]: cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

it.each([
  "uninitialized linked worktree",
  "linked worktree after failed automatic setup",
  "initialized submodule",
  "deinitialized submodule",
] as const)(
  "installs the staged gitlink from the tracked URL when the %s has a stale cached URL",
  (state) => {
    using project = fixture(state);
    const config = project.sharedConfig();
    const gitmodules = project.workingGitmodules();
    const localFile = NodePath.join(project.omp, "local.txt");
    if (state === "initialized submodule") NodeFS.writeFileSync(localFile, "local work\n");

    const result = project.installSource();
    expect(result.status, result.stderr).toBe(0);
    expect(project.ompGit("rev-parse", "HEAD")).toBe(project.pin);
    expect(project.headPin()).toBe(project.oldPin);
    expect(project.indexPin()).toBe(project.pin);
    expect(project.sharedConfig()).toBe(config);
    expect(project.workingGitmodules()).toBe(gitmodules);
    expect(project.ompGit("config", "--get", "remote.origin.url")).toBe(
      state === "uninitialized linked worktree" ? project.privateUrl : project.publicUrl,
    );
    if (state === "initialized submodule")
      expect(NodeFS.readFileSync(localFile, "utf8")).toBe("local work\n");
  },
);

it("preserves OMP edits that conflict with the pinned checkout", () => {
  using project = fixture("initialized submodule");
  const file = NodePath.join(project.omp, "revision.txt");
  NodeFS.writeFileSync(file, "uncommitted code\n");

  const result = project.installSource();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("local changes");
  expect(NodeFS.readFileSync(file, "utf8")).toBe("uncommitted code\n");
  expect(project.ompGit("rev-parse", "HEAD")).toBe(project.oldPin);
  expect(project.indexPin()).toBe(project.pin);
});

it.each(["staged", "untracked", "ignored"] as const)(
  "preserves %s local work when OMP has no current revision",
  (kind) => {
    using project = fixture("linked worktree after failed automatic setup");
    const file = NodePath.join(project.omp, "revision.txt");
    NodeFS.writeFileSync(file, "local work\n");
    if (kind === "staged") {
      project.ompGit("add", "revision.txt");
      NodeFS.unlinkSync(file);
    }
    if (kind === "ignored") {
      const excludes = project.ompGit(
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "info/exclude",
      );
      NodeFS.appendFileSync(excludes, "\nrevision.txt\n");
    }
    const files = project.ompGit("ls-files", "--stage", "--others");
    const config = project.sharedConfig();

    const result = project.installSource();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("would be overwritten by checkout");
    expect(project.ompGit("ls-files", "--stage", "--others")).toBe(files);
    if (kind === "staged") {
      expect(project.ompGit("show", ":revision.txt")).toBe("local work");
      expect(NodeFS.existsSync(file)).toBe(false);
    } else {
      expect(NodeFS.readFileSync(file, "utf8")).toBe("local work\n");
    }
    expect(() => project.ompGit("rev-parse", "--verify", "HEAD")).toThrow();
    expect(project.indexPin()).toBe(project.pin);
    expect(project.sharedConfig()).toBe(config);
    expect(project.ompGit("config", "--get", "remote.origin.url")).toBe(project.publicUrl);
  },
);
