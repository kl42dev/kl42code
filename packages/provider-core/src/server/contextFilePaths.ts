// @effect-diagnostics nodeBuiltinImport:off -- Contained opens require native file descriptors and flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type * as Path from "effect/Path";

const DIRECTORY_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_DIRECTORY ?? 0);
const FILE_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const MAX_LINKS = 32;

export const contextFilePathsSupported = (platform: NodeJS.Platform) =>
  platform === "darwin" || platform === "linux";

export interface ContextFilePath {
  readonly path: string;
  readonly stat: NodeFS.Stats;
}

export interface ContextFileRoot {
  readonly requested: string;
  readonly path: string;
}

export type ContextPathFailure = "missing" | "unreadable" | "outside-allowed-roots";
type PathStep =
  | ContextFilePath
  | { readonly redirect: string; readonly requiresDirectory: boolean };

export function isWithinRoot(path: Path.Path, candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function sameEntry(left: NodeFS.Stats, right: NodeFS.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function descriptorPath(handle: NodeFSP.FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

export class ContextFilePaths {
  readonly #path: Path.Path;
  readonly #platform: NodeJS.Platform;
  readonly #signal: AbortSignal;
  readonly #roots = new Map<string, Promise<ContextFileRoot>>();

  constructor(path: Path.Path, platform: NodeJS.Platform, signal: AbortSignal) {
    this.#path = path;
    this.#platform = platform;
    this.#signal = signal;
  }

  root(requested: string): Promise<ContextFileRoot> {
    const cached = this.#roots.get(requested);
    if (cached) return cached;
    const resolved = this.#resolveRoot(requested);
    this.#roots.set(requested, resolved);
    return resolved;
  }

  async #resolveRoot(requested: string): Promise<ContextFileRoot> {
    this.#signal.throwIfAborted();
    const path = this.#path;
    // Resolve ancestors of the allowed root. The root itself still has to pass the no-follow open.
    try {
      const parent = await NodeFSP.realpath(path.dirname(requested));
      return { requested, path: path.join(parent, path.basename(requested)) };
    } catch {
      return { requested, path: requested };
    }
  }

  async #openPhysical(target: string, flags: number): Promise<NodeFSP.FileHandle> {
    this.#signal.throwIfAborted();
    const path = this.#path;
    if (this.#platform === "darwin") {
      return NodeFSP.open(target, flags | DARWIN_O_NOFOLLOW_ANY);
    }

    const root = path.parse(target).root;
    const tail = path.relative(root, target);
    const parts = tail === "" ? [] : tail.split(path.sep);
    let handle = await NodeFSP.open(root, DIRECTORY_FLAGS | NodeFS.constants.O_NOFOLLOW);
    try {
      for (const [index, part] of parts.entries()) {
        this.#signal.throwIfAborted();
        const previous = handle;
        const openFlags = index === parts.length - 1 ? flags : DIRECTORY_FLAGS;
        handle = await NodeFSP.open(
          path.join(descriptorPath(previous), part),
          openFlags | NodeFS.constants.O_NOFOLLOW,
        );
        await previous.close();
      }
      this.#signal.throwIfAborted();
      if ((await NodeFSP.readlink(descriptorPath(handle))) !== target) {
        throw new Error("Context path moved");
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #verifyDirectory(target: string, handle: NodeFSP.FileHandle) {
    this.#signal.throwIfAborted();
    if (this.#platform === "linux") {
      if ((await NodeFSP.readlink(descriptorPath(handle))) === target) return;
    } else {
      await using current = await this.#openPhysical(target, DIRECTORY_FLAGS);
      if (sameEntry(await current.stat(), await handle.stat())) return;
    }
    throw new Error("Context directory moved");
  }

  async #step(parent: string, name: string): Promise<PathStep> {
    const path = this.#path;
    await using directory = await this.#openPhysical(parent, DIRECTORY_FLAGS);
    const target = path.join(parent, name);
    const lookup = this.#platform === "linux" ? path.join(descriptorPath(directory), name) : target;
    try {
      this.#signal.throwIfAborted();
      const stat = await NodeFSP.lstat(lookup);
      if (!stat.isSymbolicLink()) return { path: target, stat };
      this.#signal.throwIfAborted();
      const link = await NodeFSP.readlink(lookup);
      // Normalizing an embedded ".." could bypass a link in the preceding component.
      const parts = link.split(path.sep);
      const firstName = parts.findIndex((part) => part !== "" && part !== "." && part !== "..");
      if (firstName >= 0 && parts.slice(firstName + 1).includes("..")) {
        throw new Error("Unsupported context link path");
      }
      return {
        redirect: path.resolve(parent, link),
        requiresDirectory: parts.at(-1) === "" || parts.at(-1) === ".",
      };
    } finally {
      await this.#verifyDirectory(parent, directory);
    }
  }

  async find(
    candidate: string,
    roots: ReadonlyArray<ContextFileRoot>,
    projectedFile?: { readonly root: ContextFileRoot; readonly path: string },
  ): Promise<ContextFilePath | ContextPathFailure> {
    const path = this.#path;
    const rootFor = (target: string) => {
      for (const root of roots) {
        if (isWithinRoot(path, target, root.requested)) {
          return {
            root: root.path,
            target: path.join(root.path, path.relative(root.requested, target)),
          };
        }
        if (isWithinRoot(path, target, root.path)) return { root: root.path, target };
      }
      if (projectedFile) {
        const { root, path: requested } = projectedFile;
        const physical = path.join(root.path, path.relative(root.requested, requested));
        if (target === requested || target === physical)
          return { root: root.path, target: physical };
      }
      return undefined;
    };
    let target = candidate;
    let requiresDirectory = false;
    const seen = new Set<string>();

    try {
      while (seen.size <= MAX_LINKS && !seen.has(target)) {
        seen.add(target);
        const location = rootFor(target);
        if (location === undefined) return "outside-allowed-roots";
        const { root } = location;
        target = location.target;
        if (target === root) {
          await using handle = await this.#openPhysical(root, DIRECTORY_FLAGS);
          this.#signal.throwIfAborted();
          return { path: root, stat: await handle.stat() };
        }
        const parts = path.relative(root, target).split(path.sep);
        let parent = root;
        for (const [index, part] of parts.entries()) {
          const step = await this.#step(parent, part);
          if ("redirect" in step) {
            if (rootFor(step.redirect) === undefined) {
              return "outside-allowed-roots";
            }
            requiresDirectory ||= step.requiresDirectory && index === parts.length - 1;
            target = path.join(step.redirect, ...parts.slice(index + 1));
            break;
          }
          if (index === parts.length - 1 && !requiresDirectory) return step;
          if (!step.stat.isDirectory()) return seen.size > 1 ? "unreadable" : "missing";
          if (index === parts.length - 1) return step;
          parent = step.path;
        }
      }
    } catch (error) {
      if (seen.size <= 1 && isMissing(error)) return "missing";
    }
    return "unreadable";
  }

  async isWorkspaceDirectory(directory: string, root: ContextFileRoot): Promise<boolean> {
    const path = this.#path;
    const target = path.join(root.path, path.relative(root.requested, directory));
    try {
      if (contextFilePathsSupported(this.#platform)) {
        await using handle = await this.#openPhysical(target, DIRECTORY_FLAGS);
        return (await handle.stat()).isDirectory();
      }
      // Other platforms check configured folder names and omit the rule inventory.
      let current = path.parse(target).root;
      for (const name of path.relative(current, target).split(path.sep)) {
        this.#signal.throwIfAborted();
        current = path.join(current, name);
        if (!(await NodeFSP.lstat(current)).isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async readFileStat(entry: ContextFilePath): Promise<NodeFS.Stats | null> {
    try {
      await using file = await this.#openPhysical(entry.path, FILE_FLAGS);
      this.#signal.throwIfAborted();
      const stat = await file.stat();
      return stat.isFile() && sameEntry(stat, entry.stat) ? stat : null;
    } catch {
      return null;
    }
  }

  async readDirectory<A>(
    entry: ContextFilePath,
    read: (directory: NodeFS.Dir) => Promise<A>,
  ): Promise<A> {
    await using handle = await this.#openPhysical(entry.path, DIRECTORY_FLAGS);
    this.#signal.throwIfAborted();
    if (!sameEntry(await handle.stat(), entry.stat)) throw new Error("Context directory changed");
    const lookup = this.#platform === "linux" ? descriptorPath(handle) : entry.path;
    this.#signal.throwIfAborted();
    const directory = await NodeFSP.opendir(lookup, { bufferSize: 1 });
    try {
      // Darwin's path-only stream is revalidated here; each child is checked independently.
      await this.#verifyDirectory(entry.path, handle);
      return await read(directory);
    } finally {
      await directory.close();
    }
  }
}
