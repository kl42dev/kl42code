export function generateProjectSetupScript(input: {
  command: string;
  envFiles: readonly { path: string; required: boolean }[];
}): string {
  for (const file of input.envFiles) {
    if (
      /[\\:\0]/.test(file.path) ||
      file.path.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error(`Invalid environment file path: ${file.path}`);
    }
  }

  return String.raw`import { lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";

const envFiles = ${JSON.stringify(input.envFiles)};
const command = ${JSON.stringify(input.command)};

function within(root, target) {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function filePath(root, path, createParents) {
  const parts = path.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    const next = join(parent, part);
    if (!lstatSync(next, { throwIfNoEntry: false }) && createParents) mkdirSync(next);
    parent = realpathSync(next);
    if (!within(root, parent)) throw new Error("Environment path escapes outside project: " + path);
    if (!lstatSync(parent).isDirectory()) throw new Error("Environment parent is not a directory: " + path);
  }
  return join(parent, parts.at(-1));
}

try {
  const projectRoot = process.env.T3CODE_PROJECT_ROOT;
  if (!projectRoot) throw new Error("T3CODE_PROJECT_ROOT is required for project setup.");
  const sourceRoot = realpathSync(projectRoot);
  const worktreeRoot = realpathSync(process.cwd());

  for (const file of envFiles) {
    let source;
    try {
      source = filePath(sourceRoot, file.path, false);
      if (!lstatSync(source).isFile()) throw new Error("Environment source must be a regular file: " + file.path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (file.required) throw new Error("Required environment file is missing: " + file.path);
      console.log("Skipped missing optional environment file: " + file.path);
      continue;
    }
    const destination = filePath(worktreeRoot, file.path, true);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) {
      let target;
      try { target = realpathSync(destination); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (target !== source) throw new Error("Conflicting environment symlink: " + file.path);
      console.log("Already linked environment file: " + file.path);
      continue;
    }
    if (existing?.isFile()) {
      console.log("Preserved existing environment file: " + file.path);
      continue;
    }
    if (existing) throw new Error("Environment destination is not a regular file: " + file.path);
    try {
      symlinkSync(source, destination, "file");
    } catch (error) {
      if (error.code === "EPERM" && process.platform === "win32") {
        throw new Error("Cannot link " + file.path + ": enable Windows Developer Mode or run with symlink permission. No environment file was copied.");
      }
      throw error;
    }
    console.log("Linked environment file: " + file.path);
  }

  if (command.trim()) {
    const result = spawnSync(command, { cwd: worktreeRoot, shell: true, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.signal) throw new Error("Setup command terminated by " + result.signal);
    process.exitCode = result.status ?? 1;
  }
} catch (error) {
  console.error("Project setup failed: " + error.message);
  process.exitCode = 1;
}
`;
}
