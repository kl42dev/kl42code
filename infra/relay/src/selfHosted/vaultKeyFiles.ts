// @effect-diagnostics nodeBuiltinImport:off -- The runtime and offline escrow share this Node descriptor and codec boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { authenticatesVaultCanary, type VaultCanary } from "./vaultCrypto.ts";

// @effect-diagnostics-next-line extendsNativeError:off -- The pure Node boundary throws redacted file errors.
export class VaultKeyFileError extends Error {}

export const maximumRingBytes = 16 * 1024;
export const maximumCanaryBytes = 512;

const keyIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const maximumGeneration = 9_223_372_036_854_775_807n;
const invalidRing = "The Vault keyring is not a supported canonical keyring.";
const invalidCanary = "The Vault canary is not a supported canonical canary.";
const topologyError = "Use an absolute Vault file path in a private, owned 0700 directory.";

export interface VaultRing {
  readonly generation: bigint;
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, NodeCrypto.KeyObject>;
}

export function isVaultKeyId(input: unknown): input is string {
  return typeof input === "string" && keyIdPattern.test(input);
}

export function parseVaultGeneration(input: unknown): bigint | undefined {
  if (typeof input !== "string" || !/^[1-9][0-9]{0,18}$/u.test(input)) return undefined;
  const number = BigInt(input);
  return number <= maximumGeneration ? number : undefined;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function decodeJson(bytes: Uint8Array, limit: number, message: string): unknown {
  if (bytes.byteLength === 0 || bytes.byteLength > limit) throw new VaultKeyFileError(message);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new VaultKeyFileError(message);
  }
}

function decodeBase64(value: unknown, length: number, message: string): Buffer {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(length / 3)) {
    throw new VaultKeyFileError(message);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== length || bytes.toString("base64") !== value) {
    bytes.fill(0);
    throw new VaultKeyFileError(message);
  }
  return bytes;
}

export function encodeVaultRing(ring: VaultRing): Buffer {
  const keys: Record<string, string> = {};
  for (const keyId of [...ring.keys.keys()].sort()) {
    const bytes = ring.keys.get(keyId)!.export();
    try {
      keys[keyId] = bytes.toString("base64");
    } finally {
      bytes.fill(0);
    }
  }
  return Buffer.from(
    JSON.stringify({
      version: 1,
      generation: ring.generation.toString(),
      activeKeyId: ring.activeKeyId,
      keys,
    }),
  );
}

export function decodeVaultRing(bytes: Uint8Array): VaultRing {
  const value = decodeJson(bytes, maximumRingBytes, invalidRing);
  if (!isRecord(value) || value["version"] !== 1 || !isRecord(value["keys"])) {
    throw new VaultKeyFileError(invalidRing);
  }
  const generation = parseVaultGeneration(value["generation"]);
  const activeKeyId = value["activeKeyId"];
  if (generation === undefined || !isVaultKeyId(activeKeyId)) {
    throw new VaultKeyFileError(invalidRing);
  }

  const keys = new Map<string, NodeCrypto.KeyObject>();
  for (const [keyId, encoded] of Object.entries(value["keys"])) {
    if (!isVaultKeyId(keyId)) throw new VaultKeyFileError(invalidRing);
    const decoded = decodeBase64(encoded, 32, invalidRing);
    try {
      keys.set(keyId, NodeCrypto.createSecretKey(decoded));
    } finally {
      decoded.fill(0);
    }
  }
  const ring = { generation, activeKeyId, keys };
  const canonical = encodeVaultRing(ring);
  try {
    // Exact re-encoding rejects duplicate members as well as noncanonical bytes.
    if (!keys.has(activeKeyId) || !canonical.equals(bytes))
      throw new VaultKeyFileError(invalidRing);
    return ring;
  } finally {
    canonical.fill(0);
  }
}

export function encodeVaultCanary(canary: VaultCanary): Buffer {
  return Buffer.from(
    JSON.stringify({
      keyId: canary.keyId,
      nonce: Buffer.from(canary.nonce).toString("base64"),
      ciphertext: Buffer.from(canary.ciphertext).toString("base64"),
    }),
  );
}

export function decodeVaultCanary(bytes: Uint8Array): VaultCanary {
  const value = decodeJson(bytes, maximumCanaryBytes, invalidCanary);
  if (!isRecord(value) || !isVaultKeyId(value["keyId"])) throw new VaultKeyFileError(invalidCanary);
  const canary = {
    keyId: value["keyId"],
    nonce: decodeBase64(value["nonce"], 12, invalidCanary),
    ciphertext: decodeBase64(value["ciphertext"], 48, invalidCanary),
  };
  if (!encodeVaultCanary(canary).equals(bytes)) throw new VaultKeyFileError(invalidCanary);
  return canary;
}

export function verifyVaultPair(ringBytes: Uint8Array, canaryBytes: Uint8Array) {
  const ring = decodeVaultRing(ringBytes);
  const canary = decodeVaultCanary(canaryBytes);
  if (
    canary.keyId !== ring.activeKeyId ||
    !authenticatesVaultCanary(canary, ring.keys.get(canary.keyId)!)
  ) {
    throw new VaultKeyFileError("The Vault canary does not match the keyring.");
  }
  return { ring, canary };
}

interface VaultFileTarget {
  readonly path: string;
  readonly directory: string;
  readonly parent: NodeFS.BigIntStats;
  readonly file: NodeFS.BigIntStats | undefined;
}

type ExistingVaultFile = VaultFileTarget & { readonly file: NodeFS.BigIntStats };

function hasSameIdentity(left: NodeFS.BigIntStats, right: NodeFS.BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.mode === right.mode
  );
}

function hasSameFile(left: NodeFS.BigIntStats, right: NodeFS.BigIntStats): boolean {
  return (
    hasSameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function isOwnedMode(stat: NodeFS.BigIntStats, mode: bigint): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o7777n) === mode;
}

function canonicalPath(path: string): string {
  if (
    !NodePath.isAbsolute(path) ||
    NodePath.normalize(path) !== path ||
    /[\u0000-\u001f\u007f]/u.test(path)
  ) {
    throw new VaultKeyFileError(topologyError);
  }
  return path;
}

function privateDirectory(directory: string): NodeFS.BigIntStats {
  const stat = NodeFS.lstatSync(directory, { bigint: true });
  if (
    !stat.isDirectory() ||
    !isOwnedMode(stat, 0o700n) ||
    NodeFS.realpathSync(directory) !== directory
  ) {
    throw new VaultKeyFileError(topologyError);
  }
  return stat;
}

function privateFile(path: string): NodeFS.BigIntStats | undefined {
  const stat = NodeFS.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !isOwnedMode(stat, 0o600n))) {
    throw new VaultKeyFileError("The Vault file must be an owned regular file with mode 0600.");
  }
  return stat;
}

export function captureVaultFileTarget(path: string): VaultFileTarget {
  const directory = NodePath.dirname(canonicalPath(path));
  try {
    const parent = privateDirectory(directory);
    const file = privateFile(path);
    if (!hasSameIdentity(parent, privateDirectory(directory)))
      throw new VaultKeyFileError(topologyError);
    return { path, directory, parent, file };
  } catch (error) {
    if (error instanceof VaultKeyFileError) throw error;
    throw new VaultKeyFileError(topologyError);
  }
}

export function assertVaultFileTarget(target: VaultFileTarget): void {
  const current = captureVaultFileTarget(target.path);
  if (
    !hasSameIdentity(target.parent, current.parent) ||
    (target.file
      ? !current.file || !hasSameFile(target.file, current.file)
      : current.file !== undefined)
  ) {
    throw new VaultKeyFileError("A Vault file or its parent changed. Check the paths and retry.");
  }
}

type VaultFileIdentity = Pick<NodeFS.BigIntStats, "dev" | "ino">;

export function sameVaultFileIdentity(left: VaultFileIdentity, right: VaultFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function vaultComparisonPath(path: string): string {
  const parent = NodePath.dirname(path);
  const absoluteParent = NodePath.isAbsolute(parent) ? parent : `${process.cwd()}/${parent}`;
  try {
    return NodePath.join(NodeFS.realpathSync.native(absoluteParent), NodePath.basename(path));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return NodePath.resolve(path);
    }
    throw error;
  }
}

export function vaultPathsOverlap(left: string, right: string): boolean {
  const leftPath = vaultComparisonPath(left);
  const rightPath = vaultComparisonPath(right);
  if (leftPath.normalize("NFD").toLowerCase() === rightPath.normalize("NFD").toLowerCase())
    return true;
  const leftFile = NodeFS.statSync(leftPath, { bigint: true, throwIfNoEntry: false });
  const rightFile = NodeFS.statSync(rightPath, { bigint: true, throwIfNoEntry: false });
  return (
    leftFile !== undefined && rightFile !== undefined && sameVaultFileIdentity(leftFile, rightFile)
  );
}

export function assertVaultStagingTarget(
  target: VaultFileTarget,
  liveFile: string | undefined,
  signerFile: string | undefined,
): void {
  if (liveFile) canonicalPath(liveFile);
  for (const reserved of [liveFile, signerFile]) {
    if (!reserved) continue;
    const directory = NodeFS.statSync(NodePath.dirname(vaultComparisonPath(reserved)), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (
      (directory && sameVaultFileIdentity(target.parent, directory)) ||
      vaultPathsOverlap(target.path, reserved)
    ) {
      throw new VaultKeyFileError(
        "Keep the staged Vault files, live keyring and Team Host signer at separate paths in separate directories.",
      );
    }
  }
}

export function assertDistinctVaultFiles(left: VaultFileTarget, right: VaultFileTarget): void {
  if (
    vaultPathsOverlap(left.path, right.path) ||
    (left.file && right.file && hasSameIdentity(left.file, right.file))
  ) {
    throw new VaultKeyFileError("Use separate paths for the Vault keyring and canary files.");
  }
}

function openCheckedFile(target: ExistingVaultFile): number {
  const descriptor = NodeFS.openSync(
    target.path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    if (!hasSameFile(target.file, NodeFS.fstatSync(descriptor, { bigint: true }))) {
      throw new VaultKeyFileError("The Vault file changed while opening it.");
    }
    return descriptor;
  } catch (error) {
    NodeFS.closeSync(descriptor);
    throw error;
  }
}

function openCheckedParent(target: VaultFileTarget): number {
  const descriptor = NodeFS.openSync(
    target.directory,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    if (!hasSameIdentity(target.parent, NodeFS.fstatSync(descriptor, { bigint: true }))) {
      throw new VaultKeyFileError(topologyError);
    }
    return descriptor;
  } catch (error) {
    NodeFS.closeSync(descriptor);
    throw error;
  }
}

export function readVaultFile(path: string, limit: number) {
  const target = captureVaultFileTarget(path);
  const expected = target.file;
  if (!expected || expected.size < 1n || expected.size > BigInt(limit)) {
    throw new VaultKeyFileError("A required Vault file is missing, empty or too large.");
  }
  const bytes = Buffer.alloc(Number(expected.size) + 1);
  const existing = { ...target, file: expected };
  try {
    const descriptor = openCheckedFile(existing);
    try {
      let length = 0;
      while (length < bytes.length) {
        const read = NodeFS.readSync(descriptor, bytes, length, bytes.length - length, length);
        if (read === 0) break;
        length += read;
      }
      if (
        length !== Number(expected.size) ||
        !hasSameFile(expected, NodeFS.fstatSync(descriptor, { bigint: true }))
      ) {
        throw new VaultKeyFileError("The Vault file changed while reading it.");
      }
      assertVaultFileTarget(target);
      return { bytes: bytes.subarray(0, length), target: existing };
    } finally {
      NodeFS.closeSync(descriptor);
    }
  } catch (error) {
    bytes.fill(0);
    if (error instanceof VaultKeyFileError) throw error;
    throw new VaultKeyFileError("The Vault file could not be opened safely.");
  }
}

export function syncVaultFile(target: ExistingVaultFile): void {
  try {
    const parent = openCheckedParent(target);
    try {
      const file = openCheckedFile(target);
      try {
        NodeFS.fsyncSync(file);
        assertVaultFileTarget(target);
        NodeFS.fsyncSync(parent);
      } finally {
        NodeFS.closeSync(file);
      }
    } finally {
      NodeFS.closeSync(parent);
    }
  } catch (error) {
    if (error instanceof VaultKeyFileError) throw error;
    throw new VaultKeyFileError("The installed Vault keyring could not be synced.");
  }
}

export function publishVaultFile(
  target: VaultFileTarget,
  bytes: Uint8Array,
  replace = false,
): VaultFileIdentity {
  if (target.file && !replace) {
    throw new VaultKeyFileError("The Vault file already exists.");
  }
  try {
    assertVaultFileTarget(target);
    const parent = openCheckedParent(target);
    try {
      const staging = NodePath.join(target.directory, `.vault-key-${NodeCrypto.randomUUID()}`);
      NodeFS.mkdirSync(staging, { mode: 0o700 });
      const stage = privateDirectory(staging);
      const temporary = NodePath.join(staging, "artifact");
      try {
        const descriptor = NodeFS.openSync(
          temporary,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            NodeFS.constants.O_NOFOLLOW,
          0o600,
        );
        let written: NodeFS.BigIntStats;
        try {
          NodeFS.fchmodSync(descriptor, 0o600);
          NodeFS.writeFileSync(descriptor, bytes);
          NodeFS.fsyncSync(descriptor);
          written = NodeFS.fstatSync(descriptor, { bigint: true });
          if (
            !hasSameFile(written, privateFile(temporary)!) ||
            !hasSameIdentity(stage, privateDirectory(staging))
          ) {
            throw new VaultKeyFileError("The staged Vault file changed before publication.");
          }
        } finally {
          NodeFS.closeSync(descriptor);
        }
        assertVaultFileTarget(target);
        if (target.file) NodeFS.renameSync(temporary, target.path);
        else NodeFS.linkSync(temporary, target.path);
        NodeFS.fsyncSync(parent);
        return written;
      } finally {
        if (hasSameIdentity(stage, privateDirectory(staging))) {
          if (privateFile(temporary)) NodeFS.unlinkSync(temporary);
          NodeFS.rmdirSync(staging);
          NodeFS.fsyncSync(parent);
        }
      }
    } finally {
      NodeFS.closeSync(parent);
    }
  } catch (error) {
    if (error instanceof VaultKeyFileError) throw error;
    throw new VaultKeyFileError("The Vault file could not be published safely.");
  }
}

export function publishVaultStagingPair(
  ring: VaultFileTarget,
  ringBytes: Uint8Array,
  canary: VaultFileTarget,
  canaryBytes: Uint8Array,
): void {
  const published = publishVaultFile(ring, ringBytes);
  const canaryFile = NodeFS.lstatSync(canary.path, { bigint: true, throwIfNoEntry: false });
  if (canaryFile && sameVaultFileIdentity(canaryFile, published)) {
    // The filesystem, rather than a Unicode approximation, resolves vacant-name aliases.
    const parent = openCheckedParent(ring);
    try {
      const current = captureVaultFileTarget(ring.path);
      if (current.file && sameVaultFileIdentity(current.file, published)) {
        NodeFS.unlinkSync(ring.path);
        NodeFS.fsyncSync(parent);
      }
    } finally {
      NodeFS.closeSync(parent);
    }
    throw new VaultKeyFileError("Use separate paths for the Vault keyring and canary files.");
  }
  publishVaultFile(canary, canaryBytes);
}
