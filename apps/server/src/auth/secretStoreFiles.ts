// @effect-diagnostics nodeBuiltinImport:off - POSIX descriptor checks, reads and writes for the local store protocol.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  type SkillTreeNative,
  type SkillTreeStat,
} from "../skills/skillTreeNative.ts";
import { ensureProtectedDirectoryAt, isProtectedDirectoryError } from "./protectedDirectory.ts";
import type { RecordSource } from "./SecretStoreFormat.ts";
import { directoryModeMatches } from "./secretStoreEntries.ts";

const linuxLocalStoreMagics = new Set([
  0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e, 0x3153464a, 0x52654973,
  0x01021994, 0x794c7630,
]);

export const isWritableLocalStoreMount = (mount: ReturnType<SkillTreeNative["storeMount"]>) =>
  mount.driver !== undefined
    ? mount.writableLocal === true && !mount.driver.toLowerCase().includes("fuse")
    : linuxLocalStoreMagics.has(mount.magic);

const isLocalStoreVolume = (native: SkillTreeNative, fd: number) =>
  native.isLocalStoreVolume(fd) || isWritableLocalStoreMount(native.storeMount(fd));

export const SecretStoreFileIdentity = Schema.Struct({
  device: Schema.String,
  inode: Schema.String,
});
export type SecretStoreFileIdentity = typeof SecretStoreFileIdentity.Type;

export class SecretStoreDiskError extends Schema.TaggedError<SecretStoreDiskError>()(
  "SecretStoreDiskError",
  {
    reason: Schema.Literals([
      "already_exists",
      "identity_mismatch",
      "unsafe_home",
      "unsafe_image",
      "unsupported_filesystem",
      "unexpected_artifact",
    ]),
  },
) {
  override get message(): string {
    return `The secret store disk check failed (${this.reason}).`;
  }
}

export const isSecretStoreDiskError = Schema.is(SecretStoreDiskError);

export type StoreBoundary = (boundary: string) => void;

const identityOf = (entry: Pick<SkillTreeStat, "dev" | "ino">): SecretStoreFileIdentity => ({
  device: entry.dev.toString(),
  inode: entry.ino.toString(),
});

export const sameIdentity = (
  left: SecretStoreFileIdentity,
  right: SecretStoreFileIdentity,
): boolean => left.device === right.device && left.inode === right.inode;

const sameInode = (
  left: Pick<SkillTreeStat, "dev" | "ino">,
  right: Pick<SkillTreeStat, "dev" | "ino">,
) => left.dev === right.dev && left.ino === right.ino;

const owned = (stat: NodeFS.BigIntStats) => {
  const uid = process.geteuid?.();
  return uid !== undefined && stat.uid === BigInt(uid);
};

type AttachedEntry = { readonly parent: StoreDirectory; readonly name: string };
type RootEntry = { readonly absolutePath: string; readonly signal?: AbortSignal | undefined };
type PrivateMode = "private" | "trusted";
type DirectoryMode = PrivateMode | "home";
type FileMode = PrivateMode | "live-fence";

export class StoreDirectory implements Disposable {
  readonly stat: NodeFS.BigIntStats;
  readonly native: SkillTreeNative;
  maintenance?: StoreBoundary | undefined;
  readonly fd: number;
  readonly location: AttachedEntry | RootEntry;
  readonly signal: AbortSignal | undefined;

  constructor(
    native: SkillTreeNative,
    fd: number,
    location: AttachedEntry | RootEntry,
    expected: Pick<SkillTreeStat, "dev" | "ino">,
    mode: DirectoryMode,
  ) {
    this.native = native;
    this.fd = fd;
    this.maintenance = "parent" in location ? location.parent.maintenance : undefined;
    this.location = location;
    this.signal = "parent" in location ? location.parent.signal : location.signal;
    try {
      this.stat = NodeFS.fstatSync(fd, { bigint: true });
      if (
        !this.stat.isDirectory() ||
        !owned(this.stat) ||
        !sameInode(this.stat, expected) ||
        !directoryModeMatches(this.stat.mode, mode)
      ) {
        throw new SecretStoreDiskError({ reason: "unsafe_image" });
      }
      this.assertAttached();
    } catch (error) {
      native.close(fd);
      throw error;
    }
  }

  get identity() {
    return identityOf(this.stat);
  }

  assertAttached() {
    this.signal?.throwIfAborted();
    let entry;
    if ("parent" in this.location) {
      const { parent, name } = this.location;
      parent.assertAttached();
      entry = this.native.statAt(parent.fd, name);
    } else {
      entry = NodeFS.lstatSync(this.location.absolutePath, { bigint: true, throwIfNoEntry: false });
    }
    const current = NodeFS.fstatSync(this.fd, { bigint: true });
    if (
      entry == null ||
      !sameInode(entry, this.stat) ||
      current.mode !== this.stat.mode ||
      !owned(current)
    ) {
      throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    }
  }

  names() {
    this.assertAttached();
    return [...this.native.names(this.fd)];
  }

  statAt(name: string) {
    this.assertAttached();
    return this.native.statAt(this.fd, name);
  }

  requireExactName(name: string) {
    if (![...this.native.names(this.fd, { asciiOnly: true })].includes(name)) {
      throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
    }
  }

  directory(name: string, mode: DirectoryMode = "private", create = false) {
    const stat = this.statAt(name);
    if (stat === null && !create) return undefined;
    if (stat !== null) {
      this.requireExactName(name);
      if (stat.kind !== "directory" || stat.dev !== this.stat.dev) {
        throw new SecretStoreDiskError({ reason: "unsafe_image" });
      }
    }
    const location = { parent: this, name };
    if (stat !== null) {
      return new StoreDirectory(
        this.native,
        this.native.openDirectory(this.fd, name),
        location,
        stat,
        mode,
      );
    }
    let fd: number;
    try {
      if (this.maintenance) this.native.checkStoreBirth(this.fd, true);
      fd = ensureProtectedDirectoryAt(this.native, this.fd, name, this.maintenance);
    } catch (cause) {
      if (isProtectedDirectoryError(cause))
        throw new SecretStoreDiskError({ reason: "unsafe_image" });
      throw cause;
    }
    const created = this.native.stat(fd);
    return new StoreDirectory(this.native, fd, location, created, "private");
  }

  file(name: string, expected: SkillTreeStat, mode: FileMode = "private", links: number = 1) {
    if (expected.kind !== "file" || expected.dev !== this.stat.dev) {
      throw new SecretStoreDiskError({ reason: "unsafe_image" });
    }
    return new StoreFile(this, name, this.native.openFile(this.fd, name), expected, mode, links);
  }

  createFile(name: string) {
    this.assertAttached();
    if (this.maintenance) this.native.checkStoreBirth(this.fd, false);
    const fd = this.native.create(this.fd, name, 0o600);
    let created: SkillTreeStat;
    try {
      this.maintenance?.("file:raw-create");
      this.native.chmod(fd, 0o600);
      created = this.native.stat(fd);
    } catch (error) {
      this.native.close(fd);
      throw error;
    }
    return new StoreFile(this, name, fd, created, "private", 1);
  }

  sync(boundary: string, fault: StoreBoundary) {
    this.assertAttached();
    syncStoreDescriptor(this, this.fd, boundary, fault);
  }

  [Symbol.dispose]() {
    this.native.close(this.fd);
  }
}

export class StoreFile implements Disposable {
  readonly stat: NodeFS.BigIntStats;
  readonly parent: StoreDirectory;
  readonly name: string;
  readonly fd: number;

  constructor(
    parent: StoreDirectory,
    name: string,
    fd: number,
    expected: SkillTreeStat | undefined,
    mode: FileMode,
    links: number,
  ) {
    this.parent = parent;
    this.name = name;
    this.fd = fd;
    try {
      this.stat = NodeFS.fstatSync(fd, { bigint: true });
      if (
        !this.stat.isFile() ||
        !owned(this.stat) ||
        this.stat.dev !== parent.stat.dev ||
        (expected !== undefined && !sameInode(this.stat, expected)) ||
        this.stat.nlink > links ||
        (mode === "trusted"
          ? (this.stat.mode & 0o022n) !== 0n
          : (this.stat.mode & 0o7777n) !== 0o600n &&
            !(mode === "live-fence" && (this.stat.mode & 0o7777n) === 0o700n))
      ) {
        throw new SecretStoreDiskError({ reason: "unsafe_image" });
      }
      if (expected !== undefined) this.assertAttached();
    } catch (error) {
      parent.native.close(fd);
      throw error;
    }
  }

  get identity() {
    return identityOf(this.stat);
  }

  assertAttached() {
    const entry = this.parent.statAt(this.name);
    const current = NodeFS.fstatSync(this.fd, { bigint: true });
    if (
      entry === null ||
      !sameInode(entry, this.stat) ||
      current.mode !== this.stat.mode ||
      !owned(current)
    ) {
      throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    }
  }

  assertUnchanged() {
    this.assertAttached();
    const current = NodeFS.fstatSync(this.fd, { bigint: true });
    if (
      current.size !== this.stat.size ||
      current.mtimeNs !== this.stat.mtimeNs ||
      current.ctimeNs !== this.stat.ctimeNs ||
      current.nlink !== this.stat.nlink
    ) {
      throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    }
  }

  assertDataUnchanged() {
    const current = NodeFS.fstatSync(this.fd, { bigint: true });
    if (
      current.size !== this.stat.size ||
      current.mtimeNs !== this.stat.mtimeNs ||
      current.mode !== this.stat.mode ||
      current.uid !== this.stat.uid ||
      current.nlink > 1n
    ) {
      throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    }
  }

  source(): RecordSource {
    return {
      size: this.stat.size,
      read: (buffer, position) =>
        new Promise((resolve, reject) => {
          this.parent.signal?.throwIfAborted();
          NodeFS.read(this.fd, buffer, 0, buffer.length, position, (error, bytes) =>
            error ? reject(error) : resolve(bytes),
          );
        }),
    };
  }

  async write(buffer: Buffer): Promise<void> {
    let offset = 0;
    while (offset < buffer.length) {
      const written = await new Promise<number>((resolve, reject) => {
        this.parent.signal?.throwIfAborted();
        NodeFS.write(this.fd, buffer, offset, buffer.length - offset, null, (error, bytes) =>
          error ? reject(error) : resolve(bytes),
        );
      });
      if (written === 0) throw new SecretStoreDiskError({ reason: "unsafe_image" });
      offset += written;
    }
  }

  readBounded(maximum: number, range: "whole" | "prefix" = "whole"): Buffer {
    if (range === "whole" && this.stat.size > BigInt(maximum))
      throw new SecretStoreDiskError({ reason: "unsafe_image" });
    const data = Buffer.alloc(Math.min(Number(this.stat.size), maximum));
    try {
      let offset = 0;
      while (offset < data.length) {
        const size = NodeFS.readSync(this.fd, data, offset, data.length - offset, offset);
        if (size === 0) throw new SecretStoreDiskError({ reason: "identity_mismatch" });
        offset += size;
      }
      this.assertUnchanged();
      return data;
    } catch (error) {
      data.fill(0);
      throw error;
    }
  }

  writeSmall(buffer: Uint8Array) {
    let offset = 0;
    while (offset < buffer.length) {
      const written = NodeFS.writeSync(this.fd, buffer, offset, buffer.length - offset, null);
      if (written === 0) throw new SecretStoreDiskError({ reason: "unsafe_image" });
      offset += written;
    }
  }

  writeTemporaryBytes(bytes: Buffer, boundary: string, fault: StoreBoundary) {
    fault(`${boundary}:after-create`);
    const prefix = Math.floor(bytes.length / 2);
    this.writeSmall(bytes.subarray(0, prefix));
    fault(`${boundary}:after-partial-write`);
    this.writeSmall(bytes.subarray(prefix));
  }

  sync(boundary: string, fault: StoreBoundary) {
    this.assertAttached();
    syncStoreDescriptor(this.parent, this.fd, boundary, fault);
  }

  [Symbol.dispose]() {
    this.parent.native.close(this.fd);
  }
}

function syncStoreDescriptor(
  directory: StoreDirectory,
  fd: number,
  boundary: string,
  fault: StoreBoundary,
) {
  fault(`${boundary}:before-sync`);
  if (directory.maintenance) directory.native.strongSync(fd);
  else directory.native.sync(fd);
  fault(`${boundary}:after-sync`);
}

function openStoreBase(
  baseDir: string,
  platform = HostProcess.Platform.defaultValue(),
  architecture = HostProcess.Architecture.defaultValue(),
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!NodePath.isAbsolute(baseDir) || NodePath.normalize(baseDir) !== baseDir) {
    throw new SecretStoreDiskError({ reason: "unsafe_home" });
  }
  const stat = NodeFS.lstatSync(baseDir, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!stat.isDirectory()) {
    throw new SecretStoreDiskError({ reason: "unsafe_home" });
  }
  const physicalBase = NodeFS.realpathSync.native(baseDir);
  const scope = new DisposableStack();
  try {
    const { native } = scope.use(openSkillTreeNative(platform, architecture));
    const base = scope.use(
      new StoreDirectory(
        native,
        native.openRoot(physicalBase),
        { absolutePath: physicalBase, signal },
        stat,
        "home",
      ),
    );
    if (!isLocalStoreVolume(native, base.fd)) {
      throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
    }
    const lifetime = scope.move();
    return { base, [Symbol.dispose]: () => lifetime.dispose() };
  } catch (cause) {
    if (
      isSkillTreeNativeError(cause) &&
      cause.call !== "load" &&
      ["unsupported", "cross-device"].includes(cause.reason)
    ) {
      throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
    }
    throw cause;
  } finally {
    scope.dispose();
  }
}

export function openSecretStoreBase(
  baseDir: string,
  stateDir: string,
  platform?: NodeJS.Platform,
  architecture?: NodeJS.Architecture,
  signal?: AbortSignal,
) {
  if (stateDir !== NodePath.join(baseDir, "userdata"))
    throw new SecretStoreDiskError({ reason: "unsafe_home" });
  return openStoreBase(baseDir, platform, architecture, signal);
}

export function openSecretStoreForObservation(
  baseDir: string,
  stateDir: string,
  platform?: NodeJS.Platform,
  architecture?: NodeJS.Architecture,
  createStateIfMissing = false,
  signal?: AbortSignal,
) {
  using scope = new DisposableStack();
  const home = scope.use(openSecretStoreBase(baseDir, stateDir, platform, architecture, signal));
  if (home === undefined) return undefined;
  const { base } = home;
  const state = scope.use(base.directory("userdata", "home", createStateIfMissing));
  if (state !== undefined && !isLocalStoreVolume(base.native, state.fd)) {
    throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
  }
  if (createStateIfMissing) base.sync("state-parent", () => {});
  const lifetime = scope.move();
  return { base, state, [Symbol.dispose]: () => lifetime.dispose() };
}

export function openSecretStoreHome(
  baseDir: string,
  stateDir: string,
  platform?: NodeJS.Platform,
  architecture?: NodeJS.Architecture,
  createStateIfMissing = false,
  signal?: AbortSignal,
) {
  const home = openSecretStoreForObservation(
    baseDir,
    stateDir,
    platform,
    architecture,
    createStateIfMissing,
    signal,
  );
  if (home?.state !== undefined) return { ...home, state: home.state };
  home?.[Symbol.dispose]();
  throw new SecretStoreDiskError({ reason: "unsafe_home" });
}

export type OpenSecretStoreHome = ReturnType<typeof openSecretStoreHome>;
