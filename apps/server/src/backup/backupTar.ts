// @effect-diagnostics nodeBuiltinImport:off -- Native streams bound archive and file contents in memory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SecretRecordProducer } from "../auth/SecretStoreFormat.ts";
import { type AuthenticatedBackupArchive, BackupCryptoError } from "./backupCrypto.ts";
import {
  BACKUP_DATABASE,
  BACKUP_IDENTITY,
  backupMemberTotal,
  type BackupArchiveVersion,
  isBackupMemberName,
  isBackupSecretMember,
  makeBackupNamespace,
  MAX_BACKUP_RECORD_BYTES,
  MAX_MANIFEST_BYTES,
  PORTABLE_BACKUP_RECORD_OVERHEAD,
} from "./backupLayout.ts";

const BLOCK_SIZE = 512;
const MANIFEST_NAME = "manifest.json";
const PAX_HEADER_NAME = "PaxHeaders/path";
const PAX_FILE_NAME = "PaxPath";
const USTAR = Buffer.from("ustar\x0000");
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const manifestFields = {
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
};
const LegacyBackupManifest = Schema.Struct({ formatVersion: Schema.Literal(1), ...manifestFields });
const PortableBackupManifest = Schema.Struct({
  formatVersion: Schema.Literal(2),
  secretStoreFormat: Schema.Literal(2),
  ...manifestFields,
});
export type BackupManifest = typeof LegacyBackupManifest.Type | typeof PortableBackupManifest.Type;
type BackupMetadata =
  | Omit<typeof LegacyBackupManifest.Type, "sha256">
  | Omit<typeof PortableBackupManifest.Type, "sha256">;

const legacyManifest = Schema.decodeUnknownSync(Schema.fromJsonString(LegacyBackupManifest));
const portableManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PortableBackupManifest));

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
const isBackupCryptoError = Schema.is(BackupCryptoError);

function checkedMemberTotal(
  name: string,
  size: number,
  total: number,
  version: BackupArchiveVersion,
) {
  if (
    isBackupSecretMember(name, version) &&
    size > MAX_BACKUP_RECORD_BYTES + (version === 2 ? PORTABLE_BACKUP_RECORD_OVERHEAD : 0)
  ) {
    throw new BackupCryptoError({ reason: "record_size" });
  }
  const next = backupMemberTotal(name, size, total, version);
  if (next === undefined) throw new BackupTarError({ reason: "entry" });
  return next;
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

type BackupTarEntry = { readonly name: string } & (
  | { readonly path: string }
  | { readonly size: number; readonly stream: () => AsyncIterable<Buffer> }
);

export async function* packBackupTar(
  entries: ReadonlyArray<BackupTarEntry>,
  metadata: BackupMetadata,
): AsyncGenerator<Buffer> {
  const { formatVersion: version } = metadata;
  const admit = makeBackupNamespace(version);
  for (const { name } of entries) {
    if (!admit(name)) throw new BackupTarError({ reason: "entry" });
  }
  const sha256: Array<BackupManifest["sha256"][number]> = [];
  let total = 0;
  for (const entry of entries) {
    const secret = isBackupSecretMember(entry.name, version);
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
      if (version === 2 && secret && "path" in entry)
        throw new BackupTarError({ reason: "source" });
      await using file =
        "path" in entry
          ? await NodeFSP.open(entry.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
          : undefined;
      const stat = await file?.stat();
      if (stat !== undefined && !stat.isFile()) throw new BackupTarError({ reason: "source" });
      const size = "size" in entry ? entry.size : stat!.size;
      total = checkedMemberTotal(entry.name, size, total, version);
      yield* fileHeaders(entry.name, size);
      const hash = NodeCrypto.createHash("sha256");
      let length = 0;
      const stream = "stream" in entry ? entry.stream() : file!.createReadStream({ end: size });
      for await (const bytes of stream) {
        length += bytes.length;
        if (length > size) throw new BackupTarError({ reason: "source" });
        hash.update(bytes);
        yield bytes;
      }
      if (length !== size) throw new BackupTarError({ reason: "source" });
      sha256.push({ name: entry.name, digest: hash.digest("hex") });
      yield Buffer.alloc(padding(size));
    } catch (cause) {
      if ("stream" in entry || isBackupTarError(cause) || isBackupCryptoError(cause)) throw cause;
      throw new BackupTarError({ reason: "source", ...(secret ? {} : { cause }) });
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

async function readPaxPath(
  reader: ReturnType<typeof tarReader>,
  size: number,
  version: BackupArchiveVersion,
) {
  if (size > 2048) throw new BackupTarError({ reason: "entry" });
  const record = textDecoder.decode(await reader.read(size));
  const match = /^([1-9][0-9]*) path=([^\n]+)\n$/.exec(record);
  if (match === null || Number(match[1]) !== size || !isBackupMemberName(match[2]!, version)) {
    throw new BackupTarError({ reason: "entry" });
  }
  await reader.read(padding(size));
  return match[2]!;
}

type BackupMemberSink = (name: string, size: number, body: AsyncIterable<Buffer>) => Promise<void>;

async function readTar(
  source: AsyncIterable<Buffer>,
  version: BackupArchiveVersion,
  consume?: BackupMemberSink,
): Promise<BackupManifest> {
  const reader = tarReader(source);
  const digests = new Map<string, string | undefined>();
  const admit = makeBackupNamespace(version);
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
      extendedPath = await readPaxPath(reader, header.size, version);
      continue;
    }
    if (extendedPath !== undefined && header.name !== PAX_FILE_NAME) {
      throw new BackupTarError({ reason: "entry" });
    }
    const name = extendedPath ?? header.name;
    extendedPath = undefined;
    if (name === MANIFEST_NAME) {
      if (header.size > MAX_MANIFEST_BYTES) throw new BackupTarError({ reason: "manifest" });
      const decode = version === 1 ? legacyManifest : portableManifest;
      manifest = decode(textDecoder.decode(await reader.read(header.size)), {
        onExcessProperty: "error",
      });
    } else {
      if (!admit(name)) {
        throw new BackupTarError({ reason: "entry" });
      }
      if (digests.size >= MAX_MANIFEST_BYTES / 86) {
        throw new BackupTarError({ reason: "manifest" });
      }
      total = checkedMemberTotal(name, header.size, total, version);
      if (consume === undefined) {
        await reader.skip(header.size);
        digests.set(name, undefined);
      } else {
        const hash = NodeCrypto.createHash("sha256");
        const body = async function* () {
          for await (const chunk of reader.take(header.size)) {
            hash.update(chunk);
            yield chunk;
          }
        };
        await consume(name, header.size, body());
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
        (consume !== undefined && digests.get(name) !== digest) || !digests.delete(name),
    )
  ) {
    throw new BackupTarError({ reason: "manifest" });
  }
  return manifest;
}

function writeMember(destination: string, signal?: AbortSignal): BackupMemberSink {
  return async (name, _size, body) => {
    const file = NodePath.join(destination, name);
    try {
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
      await NodeStreamPromises.pipeline(
        body,
        NodeFS.createWriteStream(file, { flags: "wx", mode: 0o600 }),
        { signal },
      );
    } catch (cause) {
      if (isBackupSecretMember(name, 1)) throw new BackupTarError({ reason: "tar" });
      throw cause;
    }
  };
}

async function readCompressedTar(
  compressed: AsyncIterable<Buffer>,
  version: BackupArchiveVersion,
  consume?: BackupMemberSink,
  signal?: AbortSignal,
) {
  try {
    return await NodeStreamPromises.pipeline(
      compressed,
      NodeZlib.createGunzip(),
      (source: AsyncIterable<Buffer>) => readTar(source, version, consume),
      { signal },
    );
  } catch (cause) {
    if (isBackupTarError(cause) || isBackupCryptoError(cause)) throw cause;
    if (cause instanceof Schema.SchemaError) throw new BackupTarError({ reason: "manifest" });
    throw new BackupTarError({ reason: "tar", cause });
  }
}

export function verifyBackupTar(
  archive: AuthenticatedBackupArchive,
  destination: string,
  signal?: AbortSignal,
): Promise<BackupManifest> {
  const write = writeMember(destination, signal);
  return readCompressedTar(
    archive.compressed,
    archive.version,
    async (name, size, body) => {
      if (!isBackupSecretMember(name, archive.version)) return write(name, size, body);
      if (archive.version === 2) return archive.verifyRecord(name, size, body);
      for await (const chunk of body) chunk.fill(0);
    },
    signal,
  );
}

export function materializeBackupTar(
  archive: AuthenticatedBackupArchive,
  destination: string,
  sealSecret: (
    basename: string,
    clearSize: number,
    writeWith: SecretRecordProducer,
  ) => Effect.Effect<void, Error>,
  signal?: AbortSignal,
): Promise<BackupManifest> {
  const write = writeMember(destination, signal);
  const checkSignal = Effect.suspend(() =>
    signal?.aborted ? Effect.fail(new BackupCryptoError({ reason: "aborted" })) : Effect.void,
  );
  return readCompressedTar(
    archive.compressed,
    archive.version,
    async (name, size, body) => {
      if (!isBackupSecretMember(name, archive.version)) return write(name, size, body);
      const consume: SecretRecordProducer = (onChunk) =>
        archive.version === 2
          ? archive.openRecord(name, size, body, onChunk)
          : Effect.tryPromise({
              try: async () => {
                for await (const chunk of body) {
                  try {
                    await Effect.runPromise(onChunk(chunk));
                  } finally {
                    chunk.fill(0);
                  }
                }
              },
              catch: (cause) => new Cause.UnknownError(cause),
            }).pipe(Effect.uninterruptible);
      const clearSize = archive.version === 1 ? size : size - PORTABLE_BACKUP_RECORD_OVERHEAD;
      await Effect.runPromise(
        sealSecret(NodePath.posix.basename(name), clearSize, (onChunk) =>
          consume(onChunk).pipe(Effect.andThen(checkSignal)),
        ),
      ).catch((cause) => {
        throw Cause.isUnknownError(cause) ? cause.cause : cause;
      });
    },
    signal,
  );
}

export async function extractBackupTar(
  compressedPath: string,
  destination: string,
  signal?: AbortSignal,
): Promise<BackupManifest> {
  // The legacy restore must prove the whole namespace before staging any members.
  await readCompressedTar(NodeFS.createReadStream(compressedPath), 1, undefined, signal);
  return readCompressedTar(
    NodeFS.createReadStream(compressedPath),
    1,
    writeMember(destination, signal),
    signal,
  );
}
