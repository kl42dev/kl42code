// @effect-diagnostics nodeBuiltinImport:off -- Contained opens require native file descriptors and flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const DIRECTORY_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_DIRECTORY ?? 0);
const FILE_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);
const MAX_LINKS = 32;

interface PathIdentity {
  readonly path: string;
  readonly stat: NodeFS.BigIntStats;
}

export interface ContextFilePath extends PathIdentity {
  readonly root: PathIdentity;
}

export interface ContextFileRoot {
  readonly requested: string;
  readonly path: string;
}

export type ContextPathFailure = "missing" | "unreadable" | "outside-allowed-roots";
export class ContextPathBlocked extends Schema.TaggedError<
  ContextPathBlocked,
  { readonly brand: unique symbol }
>()("ContextPathBlocked", {}) {}
export const isContextPathBlocked = Schema.is(ContextPathBlocked);

type PathStep = PathIdentity | { readonly redirect: string; readonly requiresDirectory: boolean };

interface OpenDirectory extends PathIdentity {
  readonly handle: NodeFSP.FileHandle;
}

interface DirectoryLookup extends OpenDirectory {
  readonly root: OpenDirectory;
  readonly children: Map<string, NodeFS.BigIntStats>;
}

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

function sameEntry(left: NodeFS.BigIntStats, right: NodeFS.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function descriptorPath(handle: NodeFSP.FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

export class ContextFilePaths {
  readonly #path: Path.Path;
  readonly #signal: AbortSignal;
  readonly #descriptorRelative: boolean;
  readonly #roots = new Map<string, Promise<ContextFileRoot>>();

  constructor(path: Path.Path, signal: AbortSignal, descriptorRelative = true) {
    this.#path = path;
    this.#signal = signal;
    this.#descriptorRelative = descriptorRelative;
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

  async #openPhysical(
    target: string,
    flags: number,
    base?: OpenDirectory,
  ): Promise<NodeFSP.FileHandle> {
    this.#signal.throwIfAborted();
    const path = this.#path;
    const root = base?.path ?? path.parse(target).root;
    if (!isWithinRoot(path, target, root)) throw new ContextPathBlocked();
    const tail = path.relative(root, target);
    const parts = tail === "" ? [] : tail.split(path.sep);
    let handle =
      base?.handle ?? (await NodeFSP.open(root, DIRECTORY_FLAGS | NodeFS.constants.O_NOFOLLOW));
    let current = root;
    try {
      if (base === undefined) await this.#verifyPath(root, handle);
      for (const [index, part] of parts.entries()) {
        this.#signal.throwIfAborted();
        const previous = handle;
        const openFlags = index === parts.length - 1 ? flags : DIRECTORY_FLAGS;
        try {
          handle = await NodeFSP.open(
            path.join(descriptorPath(previous), part),
            openFlags | NodeFS.constants.O_NOFOLLOW,
          );
        } catch (error) {
          await this.#verifyPath(current, previous);
          throw error;
        }
        current = path.join(current, part);
        if (previous !== base?.handle) await previous.close();
      }
      if (handle === base?.handle) handle = await NodeFSP.open(descriptorPath(handle), flags);
      await this.#verifyPath(target, handle);
      return handle;
    } catch (error) {
      if (handle !== base?.handle) await handle.close();
      throw error;
    }
  }

  async #verifyPath(target: string, handle: NodeFSP.FileHandle) {
    this.#signal.throwIfAborted();
    const current = await NodeFSP.readlink(descriptorPath(handle), { encoding: "buffer" }).catch(
      () => {
        throw new ContextPathBlocked();
      },
    );
    if (!current.equals(Buffer.from(target)) || target.endsWith(" (deleted)")) {
      throw new ContextPathBlocked();
    }
  }

  async #reopen(entry: PathIdentity, flags: number, base?: OpenDirectory) {
    try {
      const handle = await this.#openPhysical(entry.path, flags, base);
      try {
        this.#signal.throwIfAborted();
        const stat = await handle.stat({ bigint: true });
        if (!sameEntry(entry.stat, stat)) throw new ContextPathBlocked();
        await this.#verifyPath(entry.path, handle);
        return { handle, stat };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } catch (error) {
      if (
        isMissing(error) ||
        (typeof error === "object" && error !== null && "code" in error && error.code === "ELOOP")
      ) {
        throw new ContextPathBlocked();
      }
      throw error;
    }
  }

  async #verifyEntry(lookup: string, expected: NodeFS.BigIntStats) {
    this.#signal.throwIfAborted();
    const stat = await NodeFSP.lstat(lookup, { bigint: true }).catch(() => {
      throw new ContextPathBlocked();
    });
    if (!sameEntry(stat, expected)) throw new ContextPathBlocked();
  }

  async #readStep(
    parent: string,
    name: string,
    directory: string,
    children?: DirectoryLookup["children"],
  ): Promise<PathStep> {
    const path = this.#path;
    const lookup = path.join(directory, name);
    this.#signal.throwIfAborted();
    const stat = await NodeFSP.lstat(lookup, { bigint: true }).catch((error: unknown) => {
      if (children !== undefined && !isMissing(error)) throw new ContextPathBlocked();
      throw error;
    });
    children?.set(name, stat);
    if (!stat.isSymbolicLink()) return { path: path.join(parent, name), stat };
    this.#signal.throwIfAborted();
    const link = await NodeFSP.readlink(lookup).catch(() => {
      throw new ContextPathBlocked();
    });
    await this.#verifyEntry(lookup, stat);
    // Normalizing an embedded ".." could bypass a link in the preceding component.
    const parts = path.sep === "\\" ? link.split(/[\\/]/) : link.split(path.sep);
    const firstName = parts.findIndex((part) => part !== "" && part !== "." && part !== "..");
    if (firstName >= 0 && parts.slice(firstName + 1).includes("..")) {
      throw new Error("Unsupported context link path");
    }
    return {
      redirect: path.resolve(parent, link),
      requiresDirectory: parts.at(-1) === "" || parts.at(-1) === ".",
    };
  }

  async #step(
    parent: PathIdentity,
    name: string,
    root: OpenDirectory,
    origin?: DirectoryLookup,
  ): Promise<PathStep> {
    const existing = origin?.path === parent.path ? origin : undefined;
    const opened =
      existing === undefined && parent.path !== root.path
        ? await this.#reopen(parent, DIRECTORY_FLAGS, root)
        : undefined;
    await using owned = opened?.handle;
    const directory = existing?.handle ?? owned ?? root.handle;
    try {
      return await this.#readStep(parent.path, name, descriptorPath(directory), existing?.children);
    } finally {
      await this.#verifyPath(parent.path, directory);
    }
  }

  async find(
    candidate: string,
    roots: ReadonlyArray<ContextFileRoot>,
    projectedFile?: { readonly root: ContextFileRoot; readonly path: string },
    origin?: DirectoryLookup,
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
        const rootPath = location.root;
        target = location.target;
        const existing = origin?.root.path === rootPath ? origin.root : undefined;
        await using owned =
          this.#descriptorRelative && existing === undefined
            ? await this.#openPhysical(rootPath, DIRECTORY_FLAGS)
            : undefined;
        const handle = owned ?? existing?.handle;
        this.#signal.throwIfAborted();
        const stat =
          existing?.stat ??
          (handle === undefined
            ? await this.#lstatNoFollow(rootPath)
            : await handle.stat({ bigint: true }));
        if (!stat?.isDirectory()) return "missing";
        const root = { path: rootPath, stat };
        const scope = handle === undefined ? undefined : { ...root, handle };
        try {
          if (target === rootPath) return { ...root, root };
          const start =
            seen.size === 1 && existing !== undefined && origin?.path === path.dirname(target)
              ? origin
              : undefined;
          let parent: PathIdentity = start ?? root;
          const parts = path.relative(parent.path, target).split(path.sep);
          for (const [index, part] of parts.entries()) {
            const step =
              scope === undefined
                ? await this.#readStep(parent.path, part, parent.path)
                : await this.#step(parent, part, scope, start);
            if ("redirect" in step) {
              if (rootFor(step.redirect) === undefined) return "outside-allowed-roots";
              requiresDirectory ||= step.requiresDirectory && index === parts.length - 1;
              target = path.join(step.redirect, ...parts.slice(index + 1));
              break;
            }
            const last = index === parts.length - 1;
            if (last && !requiresDirectory) return { ...step, root };
            if (!step.stat.isDirectory()) return seen.size > 1 ? "unreadable" : "missing";
            if (last) return { ...step, root };
            parent = step;
          }
        } finally {
          if (handle !== undefined) await this.#verifyPath(rootPath, handle);
        }
      }
    } catch (error) {
      if (isContextPathBlocked(error)) throw error;
      if (seen.size <= 1 && isMissing(error)) return "missing";
    }
    return "unreadable";
  }

  async #lstatNoFollow(target: string): Promise<NodeFS.BigIntStats | undefined> {
    const path = this.#path;
    let current = path.parse(target).root;
    let stat: NodeFS.BigIntStats | undefined;
    for (const name of path.relative(current, target).split(path.sep)) {
      if (stat !== undefined && !stat.isDirectory()) return undefined;
      this.#signal.throwIfAborted();
      current = path.join(current, name);
      stat = await NodeFSP.lstat(current, { bigint: true });
    }
    return stat;
  }

  async isWorkspaceDirectory(directory: string, root: ContextFileRoot): Promise<boolean> {
    const path = this.#path;
    const target = path.join(root.path, path.relative(root.requested, directory));
    try {
      return (await this.#lstatNoFollow(target))?.isDirectory() === true;
    } catch {
      return false;
    }
  }

  async readFileStat(entry: ContextFilePath): Promise<NodeFS.BigIntStats | null> {
    try {
      if (!this.#descriptorRelative) {
        const current = await this.#lstatNoFollow(entry.path);
        if (!current?.isFile() || !sameEntry(entry.stat, current)) return null;
        this.#signal.throwIfAborted();
        await using file = await NodeFSP.open(
          entry.path,
          FILE_FLAGS | (NodeFS.constants.O_NOFOLLOW ?? 0),
        );
        this.#signal.throwIfAborted();
        const stat = await file.stat({ bigint: true });
        return stat.isFile() && sameEntry(entry.stat, stat) ? stat : null;
      }
      const openedRoot = await this.#reopen(entry.root, DIRECTORY_FLAGS);
      await using root = openedRoot.handle;
      const opened = await this.#reopen(entry, FILE_FLAGS, { ...entry.root, handle: root });
      await using file = opened.handle;
      await this.#verifyPath(entry.root.path, root);
      await this.#verifyPath(entry.path, file);
      return opened.stat.isFile() ? opened.stat : null;
    } catch (error) {
      if (isContextPathBlocked(error)) throw error;
      return null;
    }
  }

  async #verifyPortableDirectory(entry: PathIdentity) {
    const stat = await this.#lstatNoFollow(entry.path).catch(() => undefined);
    if (!stat?.isDirectory() || !sameEntry(entry.stat, stat)) throw new ContextPathBlocked();
  }

  async readDirectory<A>(
    entry: ContextFilePath,
    roots: ReadonlyArray<ContextFileRoot>,
    read: (
      directory: NodeFS.Dir,
      lookup: (name: string) => Promise<ContextFilePath | ContextPathFailure>,
    ) => Promise<A>,
  ): Promise<A> {
    if (!this.#descriptorRelative) {
      await this.#verifyPortableDirectory(entry);
      this.#signal.throwIfAborted();
      const directory = await NodeFSP.opendir(entry.path, { bufferSize: 1 });
      try {
        const result = await read(directory, (name) =>
          this.find(this.#path.join(entry.path, name), roots),
        );
        await this.#verifyPortableDirectory(entry);
        return result;
      } finally {
        await directory.close();
      }
    }
    const openedRoot = await this.#reopen(entry.root, DIRECTORY_FLAGS);
    await using rootHandle = openedRoot.handle;
    const root = { ...entry.root, handle: rootHandle };
    const opened =
      entry.path === root.path ? undefined : await this.#reopen(entry, DIRECTORY_FLAGS, root);
    await using owned = opened?.handle;
    const handle = owned ?? rootHandle;
    const stat = opened?.stat ?? openedRoot.stat;
    if (!sameEntry(entry.stat, stat)) throw new ContextPathBlocked();
    const lookup = descriptorPath(handle);
    this.#signal.throwIfAborted();
    const directory = await NodeFSP.opendir(lookup, { bufferSize: 1 }).catch(() => {
      throw new ContextPathBlocked();
    });
    const children = new Map<string, NodeFS.BigIntStats>();
    const origin = { path: entry.path, stat, root, handle, children };
    const redirects = new Map<string, ContextFilePath>();
    try {
      const result = await read(directory, async (name) => {
        const target = this.#path.join(entry.path, name);
        const child = await this.find(target, roots, undefined, origin);
        if (typeof child !== "string" && child.path !== target) redirects.set(child.path, child);
        return child;
      });
      for (const [name, stat] of children) {
        await this.#verifyEntry(this.#path.join(lookup, name), stat);
      }
      for (const child of redirects.values()) {
        if (child.path === root.path) continue;
        const parentPath = this.#path.dirname(child.path);
        await using parent = await this.#openPhysical(parentPath, DIRECTORY_FLAGS, root).catch(
          () => {
            throw new ContextPathBlocked();
          },
        );
        await this.#verifyEntry(
          this.#path.join(descriptorPath(parent), this.#path.basename(child.path)),
          child.stat,
        );
        await this.#verifyPath(parentPath, parent);
      }
      return result;
    } catch (error) {
      if (this.#signal.aborted) throw error;
      throw new ContextPathBlocked();
    } finally {
      try {
        await this.#verifyPath(entry.path, handle);
        await this.#verifyPath(root.path, rootHandle);
      } finally {
        await directory.close();
      }
    }
  }
}
