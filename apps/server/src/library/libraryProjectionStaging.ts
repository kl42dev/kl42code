// @effect-diagnostics nodeBuiltinImport:off
// The FileSystem service cannot hold a directory open or open a path without following links.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { isPortablePathSegment } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import { sha256Digest } from "./libraryRevision.ts";

/** A link, foreign owner or replaced directory where the staging tree expects its own entry. */
export class UnsafeStagingEntry extends Schema.TaggedError<UnsafeStagingEntry>()(
  "UnsafeStagingEntry",
  { reason: Schema.String },
) {}

// Darwin open(2) flag: ELOOP when any path component is a link. Node does not export it.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const DIRECTORY_FLAGS = NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY;
const READ_FLAGS = NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK;
const CREATE_FLAGS = NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL;

export interface HeldDirectory {
  readonly handle: NodeFSP.FileHandle;
  /** Absolute path the directory had when it was verified. */
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export interface ExpectedFile {
  readonly size: number;
  readonly sha256: string;
  readonly executable: boolean;
}

type Identity = { readonly dev: number; readonly ino: number };
const sameEntry = (left: Identity, right: Identity) =>
  left.dev === right.dev && left.ino === right.ino;
const errorCode = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;
const unsafe = (reason: string) => new UnsafeStagingEntry({ reason });

/**
 * Same confinement as the source scan. Linux names every entry through the held parent's
 * /proc/self/fd link, so a swapped ancestor cannot redirect it. Darwin re-walks the absolute path
 * with O_NOFOLLOW_ANY and first re-checks that the path still opens the held parent. Node reaches
 * no equivalent primitive elsewhere, so other platforms are refused.
 */
export function makeStagingTree(platform: NodeJS.Platform) {
  if (platform !== "linux" && platform !== "darwin") return null;
  const linux = platform === "linux";
  const noFollow = linux ? NodeFS.constants.O_NOFOLLOW : DARWIN_O_NOFOLLOW_ANY;
  const uid = process.getuid?.();
  const held: Array<HeldDirectory> = [];

  const base = (directory: HeldDirectory) =>
    linux ? `/proc/self/fd/${directory.handle.fd}` : directory.path;
  const lookup = (directory: HeldDirectory, name: string) => {
    if (!isPortablePathSegment(name)) throw unsafe(`not a portable entry name: ${name}`);
    return `${base(directory)}/${name}`;
  };

  const openNoFollow = async (target: string, flags: number, mode?: number) => {
    try {
      return await NodeFSP.open(target, flags | noFollow, mode);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "ELOOP" || code === "ENOTDIR") {
        throw unsafe(`link or non-directory in staging path: ${target}`);
      }
      throw cause;
    }
  };

  const hold = async (target: string, path: string): Promise<HeldDirectory> => {
    const handle = await openNoFollow(target, DIRECTORY_FLAGS);
    const stat = await handle.stat().catch(async (cause: unknown) => {
      await handle.close();
      throw cause;
    });
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      await handle.close();
      throw unsafe(`not a directory owned by this process: ${path}`);
    }
    const directory = { handle, path, dev: stat.dev, ino: stat.ino };
    held.push(directory);
    return directory;
  };

  const confirm = async (directory: HeldDirectory) => {
    if (linux) return;
    const handle = await openNoFollow(directory.path, DIRECTORY_FLAGS);
    try {
      if (!sameEntry(await handle.stat(), directory)) {
        throw unsafe(`directory was replaced: ${directory.path}`);
      }
    } finally {
      await handle.close();
    }
  };

  /** The absolute path resolves, without links, to the held directory right now. */
  const confirmPath = async (path: string, directory: HeldDirectory) => {
    if (
      (await NodeFSP.realpath(path)) !== path ||
      !sameEntry(await NodeFSP.stat(path), directory)
    ) {
      throw unsafe(`path does not resolve to the verified directory: ${path}`);
    }
  };

  const verifyFile = async (target: string, entry: NodeFS.Stats, want: ExpectedFile) => {
    const handle = await openNoFollow(target, READ_FLAGS);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !sameEntry(stat, entry) || stat.size !== want.size) return false;
      const bytes = new Uint8Array(want.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return (
        length === want.size &&
        sha256Digest(bytes.subarray(0, length)) === want.sha256 &&
        ((stat.mode & 0o111) !== 0) === want.executable
      );
    } finally {
      await handle.close();
    }
  };

  const tree = {
    /** Opens a caller-owned root that must already be an absolute, link-free path. */
    openRoot: async (path: string) => {
      const root = await hold(path, path);
      await confirmPath(path, root);
      // Without /proc, Linux lookups would not be pinned to the held directory.
      if (linux && !sameEntry(await NodeFSP.stat(base(root)), root)) {
        throw unsafe("/proc/self/fd is unavailable");
      }
      return root;
    },

    /** `new` fails if the entry exists; `if-missing` reuses an existing directory. */
    makeDirectory: async (
      parent: HeldDirectory,
      name: string,
      mode: "new" | "if-missing",
      permissions = 0o755,
    ) => {
      await confirm(parent);
      try {
        await NodeFSP.mkdir(lookup(parent, name), permissions);
      } catch (cause) {
        if (mode === "new" || errorCode(cause) !== "EEXIST") throw cause;
      }
      return hold(lookup(parent, name), `${parent.path}/${name}`);
    },

    /** The existing directory entry, or null when nothing is there. Links are unsafe. */
    openExisting: async (parent: HeldDirectory, name: string) => {
      await confirm(parent);
      try {
        return await hold(lookup(parent, name), `${parent.path}/${name}`);
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") return null;
        throw cause;
      }
    },

    writeFile: async (parent: HeldDirectory, name: string, bytes: Uint8Array, mode: number) => {
      await confirm(parent);
      const handle = await openNoFollow(lookup(parent, name), CREATE_FLAGS, 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.chmod(mode);
      } finally {
        await handle.close();
      }
    },

    /** Resolves false when the target already exists, so the caller verifies it instead. */
    rename: async (parent: HeldDirectory, from: string, to: string) => {
      await confirm(parent);
      try {
        await NodeFSP.rename(lookup(parent, from), lookup(parent, to));
        return true;
      } catch (cause) {
        const code = errorCode(cause);
        if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return false;
        throw cause;
      }
    },

    /** Removes `name` only while it is still the directory this tree created there. */
    removeOwned: async (parent: HeldDirectory, name: string, owned: Identity) => {
      const current = await tree.openExisting(parent, name);
      if (current === null || !sameEntry(current, owned)) return;
      await NodeFSP.rm(lookup(parent, name), { recursive: true, force: true });
    },

    /** True when the tree holds exactly the expected regular files and no links. */
    matches: async (directory: HeldDirectory, expected: ReadonlyMap<string, ExpectedFile>) => {
      let found = 0;
      const walk = async (current: HeldDirectory, prefix: string): Promise<boolean> => {
        await confirm(current);
        for (const name of await NodeFSP.readdir(base(current))) {
          const relative = prefix ? `${prefix}/${name}` : name;
          const entry = await NodeFSP.lstat(lookup(current, name));
          if (entry.isDirectory()) {
            const child = await tree.openExisting(current, name);
            if (child === null || !sameEntry(child, entry) || !(await walk(child, relative))) {
              return false;
            }
            continue;
          }
          const want = expected.get(relative);
          if (!entry.isFile() || want === undefined) return false;
          if (!(await verifyFile(lookup(current, name), entry, want))) return false;
          found += 1;
        }
        return true;
      };
      return (await walk(directory, "")) && found === expected.size;
    },

    confirmPath,

    close: async () => {
      for (const directory of held.splice(0)) await directory.handle.close();
    },
  };
  return tree;
}

export type StagingTree = NonNullable<ReturnType<typeof makeStagingTree>>;
