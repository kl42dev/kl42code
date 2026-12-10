// @effect-diagnostics nodeBuiltinImport:off -- Node's native crypto and streams implement the SEA-compatible archive envelope.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { SecretRecordChunkSink } from "../auth/SecretStoreFormat.ts";
import {
  type BackupArchiveVersion,
  MAX_BACKUP_RECORD_BYTES,
  MAX_CONTENT_BYTES,
  MAX_MANIFEST_BYTES,
  PORTABLE_BACKUP_RECORD_OVERHEAD,
} from "./backupLayout.ts";

const MAGIC = Buffer.from("T3BACKUP");
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SALT_START = MAGIC.length + 1;
const NONCE_START = SALT_START + SALT_BYTES;
const HEADER_BYTES = NONCE_START + NONCE_BYTES;
// Include maximum TAR headers and padding, then zlib's conservative gzip bound.
const MAX_TAR_BYTES =
  MAX_CONTENT_BYTES + Math.floor(MAX_MANIFEST_BYTES / 86) * 3072 + MAX_MANIFEST_BYTES + 2048;
const MAX_ENVELOPE_BYTES =
  MAX_TAR_BYTES +
  Math.floor(MAX_TAR_BYTES / 8) +
  Math.floor(MAX_TAR_BYTES / 256) +
  Math.floor(MAX_TAR_BYTES / 512) +
  22 +
  HEADER_BYTES +
  TAG_BYTES;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };
const RECORD_MAGIC = Buffer.from("T3BR\x02");
const RECORD_SIZE_START = RECORD_MAGIC.length + NONCE_BYTES;
const RECORD_HEADER_BYTES = PORTABLE_BACKUP_RECORD_OVERHEAD - TAG_BYTES;
const READ_CHUNK_BYTES = 64 * 1024;

export class BackupCryptoError extends Schema.TaggedError<
  BackupCryptoError,
  { readonly brand: unique symbol }
>()("BackupCryptoError", {
  reason: Schema.Literals([
    "format",
    "archive_size",
    "version",
    "authentication",
    "record_authentication",
    "record_size",
    "read",
    "write",
    "exists",
    "aborted",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "format":
        return "The backup archive header is invalid. Run `t3 backup verify` on an intact copy.";
      case "archive_size":
        return "The backup archive exceeds the maximum envelope size. Run `t3 backup verify` on another trusted copy.";
      case "version":
        return "This build cannot read the backup archive version here. Run `t3 backup verify` with a compatible T3 Code build.";
      case "authentication":
        return "Could not authenticate the backup. Check the passphrase and archive, then rerun `t3 backup verify`.";
      case "record_authentication":
        return "A sealed backup record failed authentication. Run `t3 backup verify` on another trusted copy.";
      case "record_size":
        return "A backup secret record exceeds the 16 MiB limit. Check the source and rerun `t3 backup create`, or run `t3 backup verify` on another trusted archive.";
      case "aborted":
        return "Backup authentication was interrupted.";
      case "read":
        return "Could not read the backup archive. Check the path and read permissions, then rerun `t3 backup verify`.";
      case "write":
        return "Could not write the backup archive. Check permissions and available disk space.";
      case "exists":
        return "An archive already exists at that path. Choose a new destination.";
    }
  }
}

const isBackupCryptoError = Schema.is(BackupCryptoError);

function deriveKey(
  passphrase: Redacted.Redacted,
  salt: Buffer,
  signal?: AbortSignal,
): Promise<Buffer> {
  refuseAbortedAuthentication(signal);
  return new Promise((resolve, reject) => {
    const abort = () => reject(new BackupCryptoError({ reason: "aborted" }));
    signal?.addEventListener("abort", abort, { once: true });
    try {
      NodeCrypto.scrypt(Redacted.value(passphrase), salt, 32, SCRYPT, (error, key) => {
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else if (signal?.aborted) key.fill(0);
        else resolve(key);
      });
    } catch (error) {
      signal?.removeEventListener("abort", abort);
      reject(error);
    }
  });
}

async function deriveKeys(
  passphrase: Redacted.Redacted,
  salt: Buffer,
  version: BackupArchiveVersion,
  signal?: AbortSignal,
) {
  const root = await deriveKey(passphrase, salt, signal);
  if (version === 1) return { version, outer: root };
  try {
    const derive = (info: string) =>
      Buffer.from(NodeCrypto.hkdfSync("sha256", root, salt, info, 32));
    return { version, outer: derive("t3backup/v2/outer"), records: derive("t3backup/v2/records") };
  } finally {
    root.fill(0);
  }
}

interface BackupRecordInput {
  readonly clearSize: number;
  readonly authenticate: (
    consume: (bytes: Buffer) => Promise<void>,
    signal?: AbortSignal,
  ) => Promise<void>;
}

type SealBackupRecord = (member: string, record: BackupRecordInput) => AsyncIterable<Buffer>;

function recordAAD(header: Buffer, name: string) {
  const path = Buffer.from(name, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(path.length);
  return Buffer.concat([header, length, path]);
}

async function* sealRecord(
  key: Buffer,
  name: string,
  { clearSize, authenticate }: BackupRecordInput,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  if (!Number.isSafeInteger(clearSize) || clearSize < 0 || clearSize > MAX_BACKUP_RECORD_BYTES) {
    throw new BackupCryptoError({ reason: "record_size" });
  }
  const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
  const header = Buffer.concat([RECORD_MAGIC, nonce, Buffer.alloc(8)]);
  header.writeBigUInt64BE(BigInt(clearSize), RECORD_SIZE_START);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(recordAAD(header, name));
  yield header;

  const sealed = new NodeStream.PassThrough({ highWaterMark: READ_CHUNK_BYTES });
  const encrypt = async () => {
    try {
      let written = 0;
      await authenticate(async (clear) => {
        refuseAbortedAuthentication(signal);
        written += clear.length;
        if (written > clearSize) throw new BackupCryptoError({ reason: "record_authentication" });
        const ciphertext = cipher.update(clear);
        await new Promise<void>((resolve, reject) =>
          sealed.write(ciphertext, (error) => (error ? reject(error) : resolve())),
        );
      }, signal);
      refuseAbortedAuthentication(signal);
      if (written !== clearSize) throw new BackupCryptoError({ reason: "record_authentication" });
      sealed.end(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
    } catch (cause) {
      sealed.destroy(
        cause instanceof Error ? cause : new BackupCryptoError({ reason: "record_authentication" }),
      );
    }
  };
  const settled = encrypt();
  try {
    yield* sealed;
  } finally {
    sealed.destroy();
    await settled;
  }
}

type BackupTarSource =
  | AsyncIterable<Buffer>
  | { readonly formatVersion: 2; readonly pack: (seal: SealBackupRecord) => AsyncIterable<Buffer> };

export async function writeBackupArchive(
  destination: string,
  passphrase: Redacted.Redacted,
  tar: BackupTarSource,
  signal?: AbortSignal,
): Promise<void> {
  const salt = NodeCrypto.randomBytes(SALT_BYTES);
  const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
  const keys = await deriveKeys(
    passphrase,
    salt,
    "formatVersion" in tar ? tar.formatVersion : 1,
    signal,
  );
  const header = Buffer.concat([MAGIC, Buffer.from([keys.version]), salt, nonce]);

  try {
    refuseAbortedAuthentication(signal);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", keys.outer, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(header);
    const members =
      keys.version === 2 && "formatVersion" in tar
        ? tar.pack((name, record) => sealRecord(keys.records, name, record, signal))
        : (tar as AsyncIterable<Buffer>);
    await NodeStreamPromises.pipeline(
      members,
      NodeZlib.createGzip(),
      cipher,
      async function* (encrypted: AsyncIterable<Buffer>) {
        yield header;
        yield* encrypted;
        yield cipher.getAuthTag();
      },
      NodeFS.createWriteStream(destination, { flags: "wx", mode: 0o600, flush: true }),
      { signal },
    );
  } finally {
    keys.outer.fill(0);
    keys.records?.fill(0);
  }
}

async function readAt(file: NodeFSP.FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new BackupCryptoError({ reason: "format" });
  return buffer;
}

async function readEnvelope(input: NodeFSP.FileHandle, allowPortable: boolean) {
  try {
    const stat = await input.stat();
    if (
      !stat.isFile() ||
      !Number.isSafeInteger(stat.size) ||
      stat.size <= HEADER_BYTES + TAG_BYTES
    ) {
      throw new BackupCryptoError({ reason: "format" });
    }
    const tagOffset = stat.size - TAG_BYTES;
    const header = await readAt(input, HEADER_BYTES, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new BackupCryptoError({ reason: "format" });
    }
    const version = header[MAGIC.length];
    if (version !== 1 && !(version === 2 && allowPortable)) {
      throw new BackupCryptoError({ reason: "version" });
    }
    if (stat.size > MAX_ENVELOPE_BYTES) throw new BackupCryptoError({ reason: "archive_size" });
    return { version, header, tagOffset, tag: await readAt(input, TAG_BYTES, tagOffset) };
  } catch (cause) {
    if (isBackupCryptoError(cause)) throw cause;
    throw new BackupCryptoError({ reason: "read", cause });
  }
}

export async function probeArchiveEnvelope(archivePath: string): Promise<BackupArchiveVersion> {
  await using input = await openArchiveInput(archivePath);
  return (await readEnvelope(input, true)).version;
}

function refuseAbortedAuthentication(signal?: AbortSignal) {
  if (signal?.aborted) throw new BackupCryptoError({ reason: "aborted" });
}

type VerifyBackupRecord = (
  name: string,
  size: number,
  source: AsyncIterable<Buffer>,
) => Promise<void>;

async function verifyRecord(
  key: Buffer,
  name: string,
  size: number,
  source: AsyncIterable<Buffer>,
  consume?: SecretRecordChunkSink,
): Promise<void> {
  const header = Buffer.alloc(RECORD_HEADER_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  const tagStart = size - TAG_BYTES;
  let position = 0;
  let decipher: NodeCrypto.DecipherGCM | undefined;
  const corrupt = () => new BackupCryptoError({ reason: "record_authentication" });
  for await (let chunk of source) {
    if (position + chunk.length > size) throw corrupt();
    if (position < header.length) {
      const copied = chunk.copy(header, position);
      position += copied;
      chunk = chunk.subarray(copied);
      if (position < header.length) continue;
      if (
        !header.subarray(0, RECORD_MAGIC.length).equals(RECORD_MAGIC) ||
        header.readBigUInt64BE(RECORD_SIZE_START) + BigInt(PORTABLE_BACKUP_RECORD_OVERHEAD) !==
          BigInt(size)
      ) {
        throw corrupt();
      }
      decipher = NodeCrypto.createDecipheriv(
        "aes-256-gcm",
        key,
        header.subarray(RECORD_MAGIC.length, RECORD_SIZE_START),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAAD(recordAAD(header, name));
    }
    if (position < tagStart) {
      const count = Math.min(chunk.length, tagStart - position);
      const clear = decipher!.update(chunk.subarray(0, count));
      try {
        if (consume !== undefined) await Effect.runPromise(consume(clear));
      } finally {
        clear.fill(0);
      }
      position += count;
      chunk = chunk.subarray(count);
    }
    if (chunk.length > 0) position += chunk.copy(tag, position - tagStart);
  }
  if (decipher === undefined || position !== size) throw corrupt();
  try {
    decipher.setAuthTag(tag);
    decipher.final().fill(0);
  } catch {
    throw corrupt();
  }
}

export type AuthenticatedBackupArchive = { readonly compressed: AsyncIterable<Buffer> } & (
  | { readonly version: 1 }
  | {
      readonly version: 2;
      readonly verifyRecord: VerifyBackupRecord;
      readonly openRecord: (
        name: string,
        size: number,
        source: AsyncIterable<Buffer>,
        onChunk: SecretRecordChunkSink,
      ) => Effect.Effect<void, BackupCryptoError | Cause.UnknownError>;
    }
);

function openArchiveInput(path: string) {
  const { O_RDONLY, O_NONBLOCK } = NodeFS.constants;
  return NodeFSP.open(path, O_RDONLY | O_NONBLOCK).catch((cause) => {
    throw new BackupCryptoError({ reason: "read", cause });
  });
}

async function* fileChunks(
  input: NodeFSP.FileHandle,
  start: number,
  end: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  for (let position = start; position < end;) {
    refuseAbortedAuthentication(signal);
    const bytes = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, end - position));
    const { bytesRead } = await input.read(bytes, 0, bytes.length, position).catch((cause) => {
      throw new BackupCryptoError({ reason: "read", cause });
    });
    if (bytesRead === 0) throw new BackupCryptoError({ reason: "read" });
    position += bytesRead;
    yield bytes.subarray(0, bytesRead);
  }
}

export async function withAuthenticatedBackupArchive<A>(
  {
    archivePath,
    capturePath,
    passphrase,
    signal,
  }: {
    readonly archivePath: string;
    readonly capturePath: string;
    readonly passphrase: Redacted.Redacted;
    readonly signal?: AbortSignal;
  },
  use: (archive: AuthenticatedBackupArchive) => Promise<A>,
): Promise<A> {
  refuseAbortedAuthentication(signal);
  let created = false;
  let captured: NodeFSP.FileHandle | undefined;
  try {
    {
      await using input = await openArchiveInput(archivePath);
      const { tagOffset } = await readEnvelope(input, true);
      try {
        await using writer = await NodeFSP.open(capturePath, "wx", 0o600);
        created = true;
        for await (const bytes of fileChunks(input, 0, tagOffset + TAG_BYTES, signal)) {
          await writer.writeFile(bytes, { signal });
        }
        await writer.chmod(0o400);
        const expected = await writer.stat({ bigint: true });
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
        captured = await NodeFSP.open(capturePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const opened = await captured.stat({ bigint: true });
        if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
          throw new BackupCryptoError({ reason: "read" });
        }
      } catch (cause) {
        refuseAbortedAuthentication(signal);
        if (isBackupCryptoError(cause)) throw cause;
        throw new BackupCryptoError({ reason: "write", cause });
      }
    }
    const file = captured;
    const original = await file.stat({ bigint: true });
    const assertCaptureUnchanged = async () => {
      const current = await file.stat({ bigint: true });
      if (
        original.size !== current.size ||
        original.mtimeNs !== current.mtimeNs ||
        original.ctimeNs !== current.ctimeNs
      ) {
        throw new BackupCryptoError({ reason: "read" });
      }
    };
    const { version, header, tagOffset, tag } = await readEnvelope(file, true);
    const keys = await deriveKeys(
      passphrase,
      header.subarray(SALT_START, NONCE_START),
      version,
      signal,
    );
    try {
      async function* decrypt() {
        const decipher = NodeCrypto.createDecipheriv(
          "aes-256-gcm",
          keys.outer,
          header.subarray(NONCE_START),
          {
            authTagLength: TAG_BYTES,
          },
        );
        decipher.setAAD(header);
        decipher.setAuthTag(tag);
        for await (const bytes of fileChunks(file, HEADER_BYTES, tagOffset, signal)) {
          yield decipher.update(bytes);
        }
        refuseAbortedAuthentication(signal);
        try {
          decipher.final().fill(0);
        } catch {
          throw new BackupCryptoError({ reason: "authentication" });
        }
      }

      for await (const bytes of decrypt()) bytes.fill(0);
      await assertCaptureUnchanged();
      let verified = false;
      const compressed = (async function* () {
        await assertCaptureUnchanged();
        yield* decrypt();
        await assertCaptureUnchanged();
        verified = true;
      })();
      const manifest = await use(
        keys.version === 1
          ? { version: 1, compressed }
          : {
              version: 2,
              compressed,
              verifyRecord: (name, size, source) => verifyRecord(keys.records, name, size, source),
              openRecord: (name, size, source, onChunk) =>
                Effect.tryPromise({
                  try: () => verifyRecord(keys.records, name, size, source, onChunk),
                  catch: (cause) =>
                    isBackupCryptoError(cause) ? cause : new Cause.UnknownError(cause),
                }).pipe(Effect.uninterruptible),
            },
      );
      if (!verified) throw new BackupCryptoError({ reason: "authentication" });
      return manifest;
    } finally {
      keys.outer.fill(0);
      keys.records?.fill(0);
    }
  } catch (cause) {
    refuseAbortedAuthentication(signal);
    throw cause;
  } finally {
    if (created) {
      try {
        await captured?.close();
      } finally {
        await NodeFSP.rm(capturePath, { force: true });
      }
    }
  }
}

export async function authenticateBackupArchive(
  archive: string,
  passphrase: Redacted.Redacted,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  refuseAbortedAuthentication(signal);
  const input = await openArchiveInput(archive);
  try {
    const { header, tagOffset, tag } = await readEnvelope(input, false);
    refuseAbortedAuthentication(signal);
    const salt = header.subarray(SALT_START, NONCE_START);
    const nonce = header.subarray(NONCE_START);
    const key = await deriveKey(passphrase, salt, signal);
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_BYTES,
    });
    key.fill(0);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    refuseAbortedAuthentication(signal);

    const output = await NodeFSP.open(destination, "wx", 0o600).catch((cause) => {
      throw new BackupCryptoError({ reason: "write", cause });
    });
    let failedAt: "read" | "authentication" | "write" | undefined;
    const recordFailure = (stage: NonNullable<typeof failedAt>) => () => {
      failedAt ??= stage;
    };
    try {
      // Register before pipeline propagates an originating error to the other streams.
      const source = input
        .createReadStream({ start: HEADER_BYTES, end: tagOffset - 1 })
        .once("error", recordFailure("read"));
      decipher.once("error", recordFailure("authentication"));
      const sink = output.createWriteStream().once("error", recordFailure("write"));
      // GCM emits plaintext before finalizing. Do not interpret it until the tag has passed.
      await NodeStreamPromises.pipeline(source, decipher, sink, { signal });
    } catch (cause) {
      await output.close();
      await NodeFSP.rm(destination, { force: true });
      throw new BackupCryptoError({ reason: failedAt ?? "authentication", cause });
    } finally {
      await output.close();
    }
  } catch (cause) {
    refuseAbortedAuthentication(signal);
    throw cause;
  } finally {
    await input.close();
  }
}
