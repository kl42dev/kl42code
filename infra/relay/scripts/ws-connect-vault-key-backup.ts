// @effect-diagnostics nodeBuiltinImport:off -- The standalone escrow tool uses Node and age.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  assertDistinctVaultFiles,
  assertVaultFileTarget,
  captureVaultFileTarget,
  isVaultKeyId,
  maximumCanaryBytes,
  maximumRingBytes,
  parseVaultGeneration,
  publishVaultFile,
  readVaultFile,
  sameVaultFileIdentity,
  verifyVaultPair,
  vaultPathsOverlap,
  VaultKeyFileError,
  type VaultRing,
} from "../src/selfHosted/vaultKeyFiles.ts";

const usage = [
  "Usage: ws-connect-vault-key-backup.sh backup --key-file FILE --canary-file FILE --recipient-file FILE [--output-dir DIR] [--forbid-recipient-file FILE]",
  "       ws-connect-vault-key-backup.sh verify ARCHIVE --identity-file FILE [--expected-generation N --expected-active-key-id UUID]",
  "       ws-connect-vault-key-backup.sh restore ARCHIVE --identity-file FILE --target-file FILE [--force]",
].join("\n");

// @effect-diagnostics-next-line extendsNativeError:off -- The standalone CLI has no Effect dependency.
class EscrowError extends Error {}

const archiveError = "The Vault archive has an invalid manifest or member inventory.";
const blockBytes = 512;
const maximumTarBytes = 32 * 1024;
const maximumArchiveBytes = 64 * 1024;
const memberLimits = {
  "manifest.json": 1_024,
  "keyring.json": maximumRingBytes,
  "canary.json": maximumCanaryBytes,
};
type Member = keyof typeof memberLimits;

function digest(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function manifest(ring: VaultRing, keyring: Uint8Array, canary: Uint8Array): Buffer {
  return Buffer.from(
    JSON.stringify({
      formatVersion: 1,
      generation: ring.generation.toString(),
      activeKeyId: ring.activeKeyId,
      sha256: { "keyring.json": digest(keyring), "canary.json": digest(canary) },
    }),
  );
}

function roundToBlock(length: number): number {
  return Math.ceil(length / blockBytes) * blockBytes;
}

function tarChecksum(header: Buffer): number {
  let checksum = 0;
  for (const [offset, byte] of header.entries()) {
    checksum += offset >= 148 && offset < 156 ? 32 : byte;
  }
  return checksum;
}

function writeTar(members: Record<Member, Buffer>): Buffer {
  const size = Object.values(members).reduce(
    (total, bytes) => total + blockBytes + roundToBlock(bytes.length),
    2 * blockBytes,
  );
  const archive = Buffer.alloc(size);
  let offset = 0;
  for (const [name, bytes] of Object.entries(members)) {
    const header = archive.subarray(offset, offset + blockBytes);
    header.write(name, 0, "ascii");
    header.write("0000600\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\x0000", 257, "ascii");
    header.write(tarChecksum(header).toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    bytes.copy(archive, offset + blockBytes);
    offset += blockBytes + roundToBlock(bytes.length);
  }
  return archive;
}

function tarNumber(field: Buffer): number {
  const text = field
    .toString("latin1")
    .replace(/[\x00 ]+$/u, "")
    .trimStart();
  if (!/^[0-7]{1,11}$/u.test(text)) throw new EscrowError(archiveError);
  return Number.parseInt(text, 8);
}

export function verifyVaultKeyTar(archive: Buffer) {
  if (
    archive.length > maximumTarBytes ||
    archive.length % blockBytes !== 0 ||
    archive.length < 2 * blockBytes
  ) {
    throw new EscrowError(archiveError);
  }
  const members = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 2 * blockBytes <= archive.length) {
    const header = archive.subarray(offset, offset + blockBytes);
    if (header.every((byte) => byte === 0)) break;
    const nameField = header.subarray(0, 100);
    const endOfName = nameField.indexOf(0);
    const name = nameField.subarray(0, endOfName).toString("latin1");
    if (
      endOfName <= 0 ||
      !Object.hasOwn(memberLimits, name) ||
      members.has(name) ||
      nameField.subarray(endOfName).some((byte) => byte !== 0) ||
      header[156] !== 48 ||
      header.subarray(157, 257).some((byte) => byte !== 0) ||
      header.subarray(257, 265).toString("latin1") !== "ustar\x0000" ||
      header.subarray(345).some((byte) => byte !== 0) ||
      tarChecksum(header) !== tarNumber(header.subarray(148, 156))
    ) {
      throw new EscrowError(archiveError);
    }
    const length = tarNumber(header.subarray(124, 136));
    const contents = offset + blockBytes;
    const next = contents + roundToBlock(length);
    if (
      length < 1 ||
      length > memberLimits[name as Member] ||
      next + 2 * blockBytes > archive.length ||
      archive.subarray(contents + length, next).some((byte) => byte !== 0)
    ) {
      throw new EscrowError(archiveError);
    }
    members.set(name, archive.subarray(contents, contents + length));
    offset = next;
  }
  const savedManifest = members.get("manifest.json");
  const ringBytes = members.get("keyring.json");
  const canaryBytes = members.get("canary.json");
  if (
    !savedManifest ||
    !ringBytes ||
    !canaryBytes ||
    archive.subarray(offset).length < 2 * blockBytes ||
    archive.subarray(offset).some((byte) => byte !== 0)
  ) {
    throw new EscrowError(archiveError);
  }
  const { ring } = verifyVaultPair(ringBytes, canaryBytes);
  if (!manifest(ring, ringBytes, canaryBytes).equals(savedManifest)) {
    throw new EscrowError(archiveError);
  }
  return { ring, ringBytes };
}

function readRegularFile(path: string, limit: number, message: string) {
  try {
    const file = NodeFS.openSync(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const stat = NodeFS.fstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.size < 1n || stat.size > BigInt(limit))
        throw new EscrowError(message);
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = NodeFS.readSync(file, bytes, length, bytes.length - length, length);
        if (read === 0) break;
        length += read;
      }
      if (length !== Number(stat.size)) throw new EscrowError(message);
      return { bytes: bytes.subarray(0, length), identity: stat };
    } finally {
      NodeFS.closeSync(file);
    }
  } catch {
    throw new EscrowError(message);
  }
}

function recipientLines(file: string) {
  const text = readRegularFile(
    file,
    64 * 1024,
    "Supply a readable age recipient file.",
  ).bytes.toString("utf8");
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function distinctRecipient(file: string, forbidden: string | undefined): string {
  const recipients = recipientLines(file);
  const recipient = recipients[0];
  if (
    recipients.length !== 1 ||
    !recipient ||
    !/^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/u.test(recipient)
  ) {
    throw new EscrowError("Supply exactly one native X25519 age recipient for Vault escrow.");
  }
  if (forbidden) {
    const otherRecipients = recipientLines(forbidden);
    if (otherRecipients.length === 0)
      throw new EscrowError("The regular backup recipient file is empty.");
    if (otherRecipients.some((other) => other.toLowerCase() === recipient)) {
      throw new EscrowError("Use a Vault escrow recipient separate from the regular relay backup.");
    }
  }
  return recipient;
}

function runAge(command: string, action: "encrypt" | "decrypt", argument: string, bytes: Buffer) {
  const child = NodeChildProcess.spawnSync(
    "sh",
    ["-c", command, "ws-connect-vault-key-backup", action, argument],
    {
      input: bytes,
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: action === "encrypt" ? maximumArchiveBytes : maximumTarBytes,
      env: { PATH: process.env["PATH"], LC_ALL: "C" },
    },
  );
  if (child.error || child.status !== 0 || !child.stdout?.length) {
    child.stdout?.fill(0);
    throw new EscrowError(
      action === "encrypt"
        ? "Could not encrypt the Vault backup. Check age and the escrow recipient."
        : "Could not authenticate the Vault archive. Check age, the archive and the custodian identity.",
    );
  }
  return child.stdout;
}

type FlagOptions = Readonly<Record<string, { readonly type: "string" | "boolean" }>>;

function flags<const Options extends FlagOptions>(
  args: string[],
  options: Options,
  allowPositionals = false,
) {
  try {
    const parsed = NodeUtil.parseArgs({ options, args, allowPositionals, tokens: true });
    const used = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== "option") continue;
      if (used.has(token.name) || token.value === "") throw new EscrowError(usage);
      used.add(token.name);
    }
    return parsed;
  } catch {
    throw new EscrowError(usage);
  }
}

function backup(command: string, args: string[]) {
  const { values } = flags(args, {
    "key-file": { type: "string" },
    "canary-file": { type: "string" },
    "recipient-file": { type: "string" },
    "output-dir": { type: "string" },
    "forbid-recipient-file": { type: "string" },
  });
  if (!values["key-file"] || !values["canary-file"] || !values["recipient-file"]) {
    throw new EscrowError(usage);
  }
  const recipient = distinctRecipient(values["recipient-file"], values["forbid-recipient-file"]);
  const stagedRing = readVaultFile(values["key-file"], maximumRingBytes);
  try {
    const stagedCanary = readVaultFile(values["canary-file"], maximumCanaryBytes);
    assertDistinctVaultFiles(stagedRing.target, stagedCanary.target);
    const { ring } = verifyVaultPair(stagedRing.bytes, stagedCanary.bytes);
    const output = NodePath.resolve(values["output-dir"] ?? stagedRing.target.directory);
    const path = NodePath.join(
      output,
      `ws-connect-vault-key-${ring.generation}-${ring.activeKeyId}-${NodeCrypto.randomUUID()}.tar.age`,
    );
    const target = captureVaultFileTarget(path);
    const tar = writeTar({
      "manifest.json": manifest(ring, stagedRing.bytes, stagedCanary.bytes),
      "keyring.json": stagedRing.bytes,
      "canary.json": stagedCanary.bytes,
    });
    try {
      const encrypted = runAge(command, "encrypt", recipient, tar);
      assertVaultFileTarget(stagedRing.target);
      assertVaultFileTarget(stagedCanary.target);
      publishVaultFile(target, encrypted);
      process.stdout.write(path + "\n");
    } finally {
      tar.fill(0);
    }
  } finally {
    stagedRing.bytes.fill(0);
  }
}

function openArchive(command: string, action: "verify" | "restore", args: string[]) {
  const { positionals, values } = flags(
    args,
    {
      "identity-file": { type: "string" },
      "expected-generation": { type: "string" },
      "expected-active-key-id": { type: "string" },
      "target-file": { type: "string" },
      force: { type: "boolean" },
    },
    true,
  );
  const archivePath = positionals[0];
  const generation = values["expected-generation"];
  const keyId = values["expected-active-key-id"];
  const targetPath = values["target-file"];
  if (
    positionals.length !== 1 ||
    !archivePath ||
    !values["identity-file"] ||
    (action === "verify" && (targetPath !== undefined || values.force !== undefined)) ||
    (action === "restore" && (!targetPath || generation !== undefined || keyId !== undefined))
  ) {
    throw new EscrowError(usage);
  }
  if (
    (generation !== undefined && parseVaultGeneration(generation) === undefined) ||
    (keyId !== undefined && !isVaultKeyId(keyId))
  ) {
    throw new EscrowError("Use a canonical Vault generation and key ID.");
  }
  const identity = captureVaultFileTarget(NodePath.resolve(values["identity-file"]));
  if (!identity.file) throw new EscrowError("Supply the custodian's private age identity file.");
  const target = targetPath ? captureVaultFileTarget(targetPath) : undefined;
  if (target) {
    assertDistinctVaultFiles(target, identity);
    if (vaultPathsOverlap(target.path, archivePath))
      throw new EscrowError("Choose a separate Vault keyring target.");
    if (target.file && !values.force)
      throw new EscrowError("The Vault keyring already exists. Use --force to replace it.");
  }

  const encrypted = readRegularFile(
    archivePath,
    maximumArchiveBytes,
    "Supply a readable Vault archive.",
  );
  if (target?.file && sameVaultFileIdentity(target.file, encrypted.identity)) {
    throw new EscrowError("Choose a separate Vault keyring target.");
  }
  const tar = runAge(command, "decrypt", identity.path, encrypted.bytes);
  try {
    assertVaultFileTarget(identity);
    const { ring, ringBytes } = verifyVaultKeyTar(tar);
    if (
      (generation !== undefined && ring.generation.toString() !== generation) ||
      (keyId !== undefined && ring.activeKeyId !== keyId)
    ) {
      throw new EscrowError("The Vault archive does not match the expected generation or key ID.");
    }
    if (target) publishVaultFile(target, ringBytes, values.force === true);
    process.stdout.write(
      JSON.stringify({
        generation: ring.generation.toString(),
        activeKeyId: ring.activeKeyId,
      }) + "\n",
    );
  } finally {
    tar.fill(0);
  }
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [command, action, ...args] = process.argv.slice(2);
    if (!command) throw new EscrowError(usage);
    if (action === "backup") backup(command, args);
    else if (action === "verify" || action === "restore") openArchive(command, action, args);
    else throw new EscrowError(usage);
  } catch (error) {
    process.stderr.write(
      (error instanceof EscrowError || error instanceof VaultKeyFileError
        ? error.message
        : "Could not complete the Vault key backup operation.") + "\n",
    );
    process.exitCode = 1;
  }
}
