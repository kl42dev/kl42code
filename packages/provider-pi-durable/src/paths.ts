// @effect-diagnostics nodeBuiltinImport:off -- lstat, statfs and no-follow file opens enforce the local ownership boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { ProviderInstanceId } from "@t3tools/contracts";
import {
  PI_DURABLE_CONTROL_DIRECTORY,
  PiDurableBinding,
  PiDurableHostRecord,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import { HostError, isHostError } from "./protocol/management.ts";

export interface HostRootPaths {
  readonly baseDir: string;
  readonly stateDir: string;
}

export const HOST_RECORD_NAME = "host.json";
export const HOST_SOCKET_NAME = "h.sock";

const uid = () => process.getuid?.();
export function hasErrno(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

export function statPath(path: string) {
  try {
    return NodeFS.lstatSync(path);
  } catch (cause) {
    if (!hasErrno(cause, "ENOENT")) throw cause;
    return undefined;
  }
}

function checkPrivateDirectory(path: string, create = false): boolean {
  if (create) {
    try {
      NodeFS.mkdirSync(path, { mode: 0o700 });
    } catch (cause) {
      if (!hasErrno(cause, "EEXIST")) throw cause;
    }
  }
  const stat = statPath(path);
  if (stat === undefined) return false;
  if (!stat.isDirectory() || stat.uid !== uid() || (stat.mode & 0o777) !== 0o700) {
    throw new HostError({ code: "unsafe-path" });
  }
  return true;
}

function checkAncestor(path: string) {
  const stat = statPath(path);
  if (
    !stat?.isDirectory() ||
    (stat.uid !== uid() && stat.uid !== 0) ||
    ((stat.mode & 0o002) !== 0 && (stat.mode & 0o1000) === 0)
  ) {
    throw new HostError({ code: "unsafe-path" });
  }
}

export function checkHostAncestors(path: string) {
  let ancestor = path;
  for (;;) {
    checkAncestor(ancestor);
    const parent = NodePath.dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
  }
}

// SQLite leases are restricted to ext, XFS, Btrfs, tmpfs, OverlayFS and ZFS on Linux.
const linuxLocalFileSystems = new Set([
  0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1,
]);

function requireLocal(path: string) {
  const type = NodeFS.statfsSync(path, { bigint: true }).type;
  const supported =
    HostProcess.Platform.defaultValue() === "darwin"
      ? type === NodeFS.statfsSync("/", { bigint: true }).type
      : linuxLocalFileSystems.has(Number(BigInt.asUintN(32, type)));
  if (!supported) throw new HostError({ code: "unsupported-filesystem" });
}

function canonicalRoots(input: HostRootPaths): HostRootPaths {
  let baseDir: string;
  try {
    baseDir = NodeFS.realpathSync(input.baseDir);
  } catch (cause) {
    if (hasErrno(cause, "ENOENT")) throw new HostError({ code: "unsafe-path" });
    throw cause;
  }
  const relative = NodePath.relative(input.baseDir, input.stateDir);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  ) {
    throw new HostError({ code: "unsafe-path" });
  }
  const stateDir = NodePath.join(baseDir, relative);
  checkHostAncestors(NodePath.dirname(stateDir));
  if (!checkPrivateDirectory(stateDir)) throw new HostError({ code: "unsafe-path" });
  requireLocal(stateDir);
  return { baseDir, stateDir };
}

export const supportsPiDurableHost = (platform: string, arch: string) =>
  (platform === "darwin" && arch === "arm64") || (platform === "linux" && arch === "x64");

export const hostSupported = supportsPiDurableHost(
  HostProcess.Platform.defaultValue(),
  HostProcess.Architecture.defaultValue(),
);

export function resolveHostPaths(input: HostRootPaths, instanceId: ProviderInstanceId) {
  if (!hostSupported) throw new HostError({ code: "unsupported-platform" });
  const roots = canonicalRoots(input);
  const key = NodeCrypto.createHash("sha256").update(instanceId).digest("base64url").slice(0, 16);
  const controlRoot = NodePath.join(roots.stateDir, PI_DURABLE_CONTROL_DIRECTORY);
  const controlDir = NodePath.join(controlRoot, key);
  const storageParent = NodePath.join(roots.stateDir, "pi-durable");
  const storageRoot = NodePath.join(storageParent, key);
  const socket = NodePath.join(controlDir, HOST_SOCKET_NAME);
  // sun_path includes its NUL terminator on both targets.
  if (Buffer.byteLength(socket) > (HostProcess.Platform.defaultValue() === "darwin" ? 103 : 107)) {
    throw new HostError({ code: "socket-path-too-long" });
  }
  return {
    roots,
    instanceId,
    controlRoot,
    controlDir,
    storageParent,
    storageRoot,
    socket,
    record: NodePath.join(controlDir, HOST_RECORD_NAME),
    key: NodePath.join(controlDir, "host.key"),
    lease: NodePath.join(controlDir, "owner.sqlite"),
    storageIdentity: NodePath.join(storageRoot, "instance-id"),
    log: NodePath.join(controlDir, "host.log"),
  };
}

export type HostPaths = ReturnType<typeof resolveHostPaths>;

function checkPrivateTree(parent: string, child: string, create: boolean): boolean {
  if (!checkPrivateDirectory(parent, create)) return false;
  requireLocal(parent);
  if (!checkPrivateDirectory(child, create)) return false;
  requireLocal(child);
  return true;
}

export const checkControlPaths = (paths: HostPaths, create = false) =>
  checkPrivateTree(paths.controlRoot, paths.controlDir, create);

export function createStorageRoot(paths: HostPaths) {
  checkPrivateTree(paths.storageParent, paths.storageRoot, true);
  const owner = readPrivateFile(paths.storageIdentity, 128)?.toString("utf8");
  if (owner !== undefined && owner !== paths.instanceId) {
    throw new HostError({ code: "identity-mismatch" });
  }
  if (owner === undefined) {
    // Existing state without its owner cannot be claimed by a differently named instance.
    if (NodeFS.readdirSync(paths.storageRoot).some((name) => name !== "instance-id.tmp")) {
      throw new HostError({ code: "identity-mismatch" });
    }
    writePrivateFile(paths.storageIdentity, paths.instanceId);
  }
}

const isStorageId = Schema.is(PiDurableBinding.fields.storageId);

export function resolveSessionPaths(paths: HostPaths, storageId: string, create: boolean) {
  if (!isStorageId(storageId)) throw new HostError({ code: "invalid-frame" });
  if (!checkPrivateTree(paths.storageParent, paths.storageRoot, false)) {
    throw new HostError({ code: "binding-missing" });
  }
  const sessions = NodePath.join(paths.storageRoot, "sessions");
  const directory = NodePath.join(sessions, storageId);
  if (!checkPrivateTree(sessions, directory, create))
    throw new HostError({ code: "binding-missing" });
  return {
    directory,
    database: NodePath.join(directory, "agent.sqlite"),
    metadata: NodePath.join(directory, "storage.json"),
  };
}

function assertPrivateFile(stat: NodeFS.Stats) {
  if (!stat.isFile() || stat.uid !== uid() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
    throw new HostError({ code: "unsafe-path" });
  }
}

export function checkPrivateFile(path: string) {
  const existing = statPath(path);
  if (existing !== undefined) assertPrivateFile(existing);
  return existing;
}

export function ensureLeaseFile(path: string) {
  const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = NodeFS.constants;
  try {
    NodeFS.closeSync(NodeFS.openSync(path, O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY, 0o600));
  } catch (cause) {
    if (!hasErrno(cause, "EEXIST")) throw cause;
  }
  assertPrivateFile(NodeFS.lstatSync(path));
}

export function readPrivateFile(path: string, limit: number): Buffer | undefined {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = NodeFS.constants;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = NodeFS.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    } catch (cause) {
      if (hasErrno(cause, "ENOENT")) return undefined;
      if (hasErrno(cause, "ELOOP")) throw new HostError({ code: "unsafe-path" });
      throw cause;
    }
    try {
      const stat = NodeFS.fstatSync(fd);
      // Atomic replacement can unlink the opened inode while the new record is already visible.
      if (stat.nlink === 0) continue;
      assertPrivateFile(stat);
      if (stat.size > limit) throw new HostError({ code: "frame-limit" });
      const bytes = Buffer.allocUnsafe(limit + 1);
      const size = NodeFS.readSync(fd, bytes);
      if (size !== stat.size) throw new HostError({ code: "invalid-frame" });
      return bytes.subarray(0, size);
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  return undefined;
}

export function writePrivateFile(path: string, data: string | Uint8Array): void {
  const existing = statPath(path);
  if (existing !== undefined) assertPrivateFile(existing);
  // Only the lease holder writes here, so it can replace its predecessor's incomplete staging file.
  const staging = `${path}.tmp`;
  const abandoned = statPath(staging);
  if (abandoned !== undefined) {
    assertPrivateFile(abandoned);
    NodeFS.unlinkSync(staging);
  }
  try {
    NodeFS.writeFileSync(staging, data, { mode: 0o600, flag: "wx", flush: true });
    NodeFS.renameSync(staging, path);
  } finally {
    NodeFS.rmSync(staging, { force: true });
  }
}

const decodeRecord = Schema.decodeUnknownSync(PiDurableHostRecord);

function readRecord(path: string, expected?: Pick<HostPaths, "instanceId" | "storageRoot">) {
  const bytes = readPrivateFile(path, 16 * 1024);
  if (bytes === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      expected !== undefined &&
      typeof value === "object" &&
      value !== null &&
      (("instanceId" in value &&
        typeof value.instanceId === "string" &&
        value.instanceId !== expected.instanceId) ||
        ("storageRoot" in value &&
          typeof value.storageRoot === "string" &&
          value.storageRoot !== expected.storageRoot))
    ) {
      throw new HostError({ code: "identity-mismatch" });
    }
    return decodeRecord(value);
  } catch (cause) {
    if (isHostError(cause)) throw cause;
    throw new HostError({ code: "invalid-frame" });
  }
}

export const isCorruptHostRecord = (cause: unknown) =>
  isHostError(cause) && (cause.code === "invalid-frame" || cause.code === "frame-limit");

export function readHostRecord(paths: HostPaths) {
  if (!checkControlPaths(paths)) return undefined;
  return readRecord(paths.record, paths);
}

export const hasHostRecord = (roots: HostRootPaths, instanceId: ProviderInstanceId) =>
  readHostRecord(resolveHostPaths(roots, instanceId)) !== undefined;

export function listHostInstances(input: HostRootPaths) {
  if (!hostSupported) return [];
  const roots = canonicalRoots(input);
  const root = NodePath.join(roots.stateDir, PI_DURABLE_CONTROL_DIRECTORY);
  if (!checkPrivateDirectory(root)) return [];
  const found: ProviderInstanceId[] = [];
  for (const name of NodeFS.readdirSync(root)) {
    if (!/^[a-zA-Z0-9_-]{16}$/.test(name)) continue;
    try {
      const directory = NodePath.join(root, name);
      if (!checkPrivateDirectory(directory)) continue;
      const record = readRecord(NodePath.join(directory, HOST_RECORD_NAME));
      if (record === undefined) continue;
      const paths = resolveHostPaths(roots, record.instanceId);
      if (paths.controlDir === directory && paths.storageRoot === record.storageRoot) {
        found.push(record.instanceId);
      }
    } catch {
      // Invalid discovery data cannot name a host to stop.
    }
  }
  return found;
}

export function checkSocket(path: string, privateMode = true): boolean {
  const stat = statPath(path);
  if (stat === undefined) return false;
  if (!stat.isSocket() || stat.uid !== uid() || (privateMode && (stat.mode & 0o777) !== 0o600)) {
    throw new HostError({ code: "unsafe-path" });
  }
  return true;
}
