// @effect-diagnostics nodeBuiltinImport:off -- Native streams bound archive and file contents in memory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import { checkLibraryFileNamespace } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import {
  BACKUP_DATABASE,
  BACKUP_IDENTITY,
  backupMemberTotal,
  isBackupMemberName,
} from "./backupLayout.ts";

const BLOCK_SIZE = 512;
const MANIFEST_NAME = "manifest.json";
const MAX_MANIFEST_BYTES = 32 * 1024 ** 2;
const PAX_HEADER_NAME = "PaxHeaders/path";
const PAX_FILE_NAME = "PaxPath";
const USTAR = Buffer.from("ustar\x0000");
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const BackupManifest = Schema.Struct({
  formatVersion: Schema.Literal(1),
  serverVersion: Schema.String,
  environmentId: Schema.String,
  maxMigrationId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  migrations: Schema.Array(
    Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
      name: Schema.String,
    }),
  ),
  sha256: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    }),
  ),
});
export type BackupManifest = typeof BackupManifest.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(BackupManifest));

export class BackupTarError extends Schema.TaggedError<
  BackupTarError,
  { readonly brand: unique symbol }
>()("BackupTarError", {
  reason: Schema.Literals(["entry", "manifest", "tar", "source"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "entry":
        return "The backup contains an unsafe, unsupported, or duplicate member, or exceeds its size limits.";
      case "manifest":
        return "The backup manifest is missing, invalid, or disagrees with its members.";
      case "tar":
        return "The backup's compressed TAR payload is invalid.";
      case "source":
        return "A backup source file was unreadable, unsafe, or changed size during backup.";
    }
  }
}

const isBackupTarError = Schema.is(BackupTarError);

function checkMemberNamespace(members: ReadonlyArray<{ readonly name: string }>) {
  if (checkLibraryFileNamespace(members.map(({ name }) => ({ path: name }))) !== null) {
    throw new BackupTarError({ reason: "entry" });
  }
}

function padding(size: number) {
  return (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE;
}

function headerChecksum(header: Buffer) {
  return header.reduce(
    (total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte),
    0,
  );
}

function tarHeader(name: string, size: number, type: "0" | "x", prefix = "") {
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(name, 0, 100, "utf8");
  header.write("0000600\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  if (size < 8 ** 11) {
    header.write(size.toString(8).padStart(11, "0") + "\0", 124);
  } else {
    // GNU tar's positive base-256 size allows snapshots larger than USTAR's 8 GiB limit.
    header[124] = 0x80;
    header.writeBigUInt64BE(BigInt(size), 128);
  }
  header.write("00000000000\0", 136);
  header.write(type, 156);
  USTAR.copy(header, 257);
  header.write(prefix, 345, 155, "utf8");
  header.write(headerChecksum(header).toString(8).padStart(6, "0") + "\0 ", 148);
  return header;
}

function* fileHeaders(name: string, size: number) {
  if (Buffer.byteLength(name) <= 100) {
    yield tarHeader(name, size, "0");
    return;
  }
  const split = name.lastIndexOf("/");
  const prefix = name.slice(0, split);
  const base = name.slice(split + 1);
  if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(base) <= 100) {
    yield tarHeader(base, size, "0", prefix);
    return;
  }

  const pathRecord = ` path=${name}\n`;
  const bytes = Buffer.byteLength(pathRecord);
  let length = bytes + String(bytes).length;
  length = bytes + String(length).length;
  const extended = Buffer.from(length + pathRecord);
  yield tarHeader(PAX_HEADER_NAME, extended.length, "x");
  yield extended;
  yield Buffer.alloc(padding(extended.length));
  yield tarHeader(PAX_FILE_NAME, size, "0");
}

export async function* packBackupTar(
  entries: ReadonlyArray<{ readonly name: string; readonly path: string }>,
  metadata: Omit<BackupManifest, "sha256">,
): AsyncGenerator<Buffer> {
  checkMemberNamespace(entries);
  const sha256: Array<BackupManifest["sha256"][number]> = [];
  let total = 0;
  for (const { name, path } of entries) {
    if (!isBackupMemberName(name)) throw new BackupTarError({ reason: "entry" });
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
      const file = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new BackupTarError({ reason: "source" });
        const size = stat.size;
        const next = backupMemberTotal(name, size, total);
        if (next === undefined) throw new BackupTarError({ reason: "entry" });
        total = next;
        yield* fileHeaders(name, size);
        const hash = NodeCrypto.createHash("sha256");
        let length = 0;
        const stream: AsyncIterable<Buffer> = file.createReadStream({ end: size });
        for await (const bytes of stream) {
          length += bytes.length;
          if (length > size) throw new BackupTarError({ reason: "source" });
          hash.update(bytes);
          yield bytes;
        }
        if (length !== size) throw new BackupTarError({ reason: "source" });
        sha256.push({ name, digest: hash.digest("hex") });
        yield Buffer.alloc(padding(size));
      } finally {
        await file.close();
      }
    } catch (cause) {
      if (isBackupTarError(cause)) throw cause;
      throw new BackupTarError({ reason: "source", cause });
    }
  }
  const manifest = Buffer.from(JSON.stringify({ ...metadata, sha256 }));
  if (manifest.length > MAX_MANIFEST_BYTES) throw new BackupTarError({ reason: "manifest" });
  yield tarHeader(MANIFEST_NAME, manifest.length, "0");
  yield manifest;
  yield Buffer.alloc(padding(manifest.length) + 2 * BLOCK_SIZE);
}

function readText(field: Buffer): string {
  const end = field.indexOf(0);
  return textDecoder.decode(end === -1 ? field : field.subarray(0, end));
}

function readOctal(field: Buffer): number {
  const value = readText(field).trim();
  if (!/^[0-7]+$/.test(value)) throw new BackupTarError({ reason: "tar" });
  return Number.parseInt(value, 8);
}

function readHeader(header: Buffer) {
  if (
    !header.subarray(257, 265).equals(USTAR) ||
    readOctal(header.subarray(148, 156)) !== headerChecksum(header)
  ) {
    throw new BackupTarError({ reason: "tar" });
  }
  const type = header[156];
  if (type !== 0 && type !== 48 && type !== 120) {
    throw new BackupTarError({ reason: "entry" });
  }
  const prefix = readText(header.subarray(345, 500));
  const base = readText(header.subarray(0, 100));
  const name = prefix === "" ? base : `${prefix}/${base}`;
  const field = header.subarray(124, 136);
  const size =
    field.readUInt32BE() === 0x80000000 ? Number(field.readBigUInt64BE(4)) : readOctal(field);
  if (!Number.isSafeInteger(size)) throw new BackupTarError({ reason: "tar" });
  return { name, size, extended: type === 120 };
}

function tarReader(source: AsyncIterable<Buffer>) {
  const iterator = source[Symbol.asyncIterator]();
  let remaining: Buffer = Buffer.alloc(0);
  async function chunk(size: number) {
    if (remaining.length === 0) {
      const next = await iterator.next();
      if (next.done) throw new BackupTarError({ reason: "tar" });
      remaining = next.value;
    }
    const bytes = remaining.subarray(0, size);
    remaining = remaining.subarray(bytes.length);
    return bytes;
  }
  async function* take(size: number) {
    while (size > 0) {
      const bytes = await chunk(size);
      yield bytes;
      size -= bytes.length;
    }
  }
  return {
    take,
    async read(size: number) {
      return Buffer.concat(await Array.fromAsync(take(size)), size);
    },
    async skip(size: number) {
      while (size > 0) size -= (await chunk(size)).length;
    },
    async end() {
      if (remaining.length !== 0 || !(await iterator.next()).done) {
        throw new BackupTarError({ reason: "tar" });
      }
    },
  };
}

async function readPaxPath(reader: ReturnType<typeof tarReader>, size: number) {
  if (size > 2048) throw new BackupTarError({ reason: "entry" });
  const record = textDecoder.decode(await reader.read(size));
  const match = /^([1-9][0-9]*) path=([^\n]+)\n$/.exec(record);
  if (match === null || Number(match[1]) !== size || !isBackupMemberName(match[2]!)) {
    throw new BackupTarError({ reason: "entry" });
  }
  await reader.read(padding(size));
  return match[2]!;
}

async function readTar(
  source: AsyncIterable<Buffer>,
  destination: string | undefined,
  signal?: AbortSignal,
): Promise<BackupManifest> {
  const reader = tarReader(source);
  const digests = new Map<string, string | undefined>();
  // The authenticated V1 manifest is last and lists digests without sizes.
  let total = 0;
  let extendedPath: string | undefined;
  let manifest: BackupManifest | undefined;
  for (;;) {
    const block = await reader.read(BLOCK_SIZE);
    if (block.every((byte) => byte === 0)) break;
    const header = readHeader(block);
    if (manifest !== undefined) throw new BackupTarError({ reason: "manifest" });
    if (header.extended) {
      if (extendedPath !== undefined || header.name !== PAX_HEADER_NAME) {
        throw new BackupTarError({ reason: "entry" });
      }
      extendedPath = await readPaxPath(reader, header.size);
      continue;
    }
    if (extendedPath !== undefined && header.name !== PAX_FILE_NAME) {
      throw new BackupTarError({ reason: "entry" });
    }
    const name = extendedPath ?? header.name;
    extendedPath = undefined;
    if (name === MANIFEST_NAME) {
      if (header.size > MAX_MANIFEST_BYTES) throw new BackupTarError({ reason: "manifest" });
      manifest = decodeManifest(textDecoder.decode(await reader.read(header.size)));
    } else {
      if (!isBackupMemberName(name) || digests.has(name)) {
        throw new BackupTarError({ reason: "entry" });
      }
      if (digests.size >= MAX_MANIFEST_BYTES / 86) {
        throw new BackupTarError({ reason: "manifest" });
      }
      const next = backupMemberTotal(name, header.size, total);
      if (next === undefined) throw new BackupTarError({ reason: "entry" });
      total = next;
      if (destination === undefined) {
        await reader.skip(header.size);
        digests.set(name, undefined);
      } else {
        const file = NodePath.join(destination, name);
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
        const hash = NodeCrypto.createHash("sha256");
        await NodeStreamPromises.pipeline(
          reader.take(header.size),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              hash.update(chunk);
              yield chunk;
            }
          },
          NodeFS.createWriteStream(file, { flags: "wx", mode: 0o600 }),
          { signal },
        );
        digests.set(name, hash.digest("hex"));
      }
    }
    await reader.skip(padding(header.size));
  }
  if (extendedPath !== undefined || !(await reader.read(BLOCK_SIZE)).every((byte) => byte === 0)) {
    throw new BackupTarError({ reason: "tar" });
  }
  await reader.end();
  if (
    manifest === undefined ||
    !digests.has(BACKUP_DATABASE) ||
    !digests.has(BACKUP_IDENTITY) ||
    manifest.sha256.length !== digests.size ||
    manifest.sha256.some(
      ({ name, digest }) =>
        (destination !== undefined && digests.get(name) !== digest) || !digests.delete(name),
    )
  ) {
    throw new BackupTarError({ reason: "manifest" });
  }
  if (destination === undefined) checkMemberNamespace(manifest.sha256);
  return manifest;
}

export async function extractBackupTar(
  compressedPath: string,
  destination: string,
  signal?: AbortSignal,
): Promise<BackupManifest> {
  const read = (output: string | undefined) =>
    NodeStreamPromises.pipeline(
      NodeFS.createReadStream(compressedPath),
      NodeZlib.createGunzip(),
      (source: AsyncIterable<Buffer>) => readTar(source, output, signal),
      { signal },
    );
  try {
    // The manifest follows the files. Check the whole namespace before materializing any of it.
    await read(undefined);
    return await read(destination);
  } catch (cause) {
    if (isBackupTarError(cause)) throw cause;
    if (cause instanceof Schema.SchemaError)
      throw new BackupTarError({ reason: "manifest", cause });
    throw new BackupTarError({ reason: "tar", cause });
  }
}
