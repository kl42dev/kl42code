// @effect-diagnostics nodeBuiltinImport:off - Node's incremental AES-GCM and SHA-256 operate on bounded buffers.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  isRecordBasename,
  RECORD_MAGIC as MAGIC,
  RECORD_HEADER_BYTES as HEADER_BYTES,
  RECORD_TAG_BYTES as TAG_BYTES,
} from "./secretStoreTemp.ts";

export { isRecordBasename } from "./secretStoreTemp.ts";

const DOMAIN = Buffer.from("t3/server-secret-store/host/v2\0");
const CHUNK_BYTES = 64 * 1024;

export class SecretStoreFormatError extends Schema.TaggedError<SecretStoreFormatError>()(
  "SecretStoreFormatError",
  { reason: Schema.Literals(["record_corrupt", "invalid_name", "record_too_large"]) },
) {
  override get message(): string {
    return `The secret record could not be processed (${this.reason}).`;
  }
}

export const isSecretStoreFormatError = Schema.is(SecretStoreFormatError);

export interface HostRecordKey {
  readonly id: string;
  readonly bytes: Uint8Array;
}

export interface RecordSource {
  readonly size: bigint;
  readonly read: (buffer: Buffer, position: number) => Promise<number>;
}

export type RecordSink = (bytes: Buffer) => Promise<void>;

export interface RecordFingerprint {
  readonly basename: string;
  readonly clearDigest: string;
  readonly clearSize: number;
}

export function bufferRecordSource(bytes: Uint8Array): RecordSource {
  return {
    size: BigInt(bytes.byteLength),
    read: async (target, position) => {
      const chunk = bytes.subarray(position, position + target.length);
      target.set(chunk);
      return chunk.length;
    },
  };
}

function boundedSize(size: bigint) {
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER - HEADER_BYTES - TAG_BYTES)) {
    throw new SecretStoreFormatError({ reason: "record_too_large" });
  }
  return Number(size);
}

function aad(header: Buffer, basename: string): Buffer {
  if (!isRecordBasename(basename)) throw new SecretStoreFormatError({ reason: "invalid_name" });
  const name = Buffer.from(basename, "utf8");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(name.length);
  return Buffer.concat([header, DOMAIN, size, name]);
}

async function readExact(source: RecordSource, bytes: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const read = await source.read(bytes.subarray(offset), position + offset);
    if (read <= 0) throw new SecretStoreFormatError({ reason: "record_corrupt" });
    offset += read;
  }
}

async function streamBytes(
  source: RecordSource,
  start: number,
  count: number,
  use: RecordSink,
): Promise<void> {
  const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, count));
  try {
    for (let offset = 0; offset < count; offset += buffer.length) {
      const chunk = buffer.subarray(0, Math.min(buffer.length, count - offset));
      await readExact(source, chunk, start + offset);
      await use(chunk);
    }
  } finally {
    buffer.fill(0);
  }
}

function recordCipher(key: HostRecordKey, basename: string, clearSize: number) {
  const nonce = NodeCrypto.randomBytes(12);
  const header = Buffer.concat([
    MAGIC,
    Buffer.from(key.id.replaceAll("-", ""), "hex"),
    nonce,
    Buffer.alloc(8),
  ]);
  header.writeBigUInt64BE(BigInt(clearSize), 33);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key.bytes, nonce);
  cipher.setAAD(aad(header, basename));
  return { header, cipher };
}

export async function sealRecord(
  key: HostRecordKey,
  basename: string,
  clear: RecordSource,
  write: RecordSink,
): Promise<RecordFingerprint> {
  const clearSize = boundedSize(clear.size);
  const { header, cipher } = recordCipher(key, basename, clearSize);
  const digest = NodeCrypto.createHash("sha256");
  await write(header);
  await streamBytes(clear, 0, clearSize, async (chunk) => {
    digest.update(chunk);
    await write(cipher.update(chunk));
  });
  const final = cipher.final();
  if (final.length > 0) await write(final);
  await write(cipher.getAuthTag());
  return { basename, clearDigest: digest.digest("hex"), clearSize };
}

export type SecretRecordChunkSink = (chunk: Uint8Array) => Effect.Effect<void, Error>;
export type SecretRecordProducer = (onChunk: SecretRecordChunkSink) => Effect.Effect<void, Error>;

export const sealRecordStream = Effect.fn("SecretStoreFormat.sealRecordStream")(function* (
  key: HostRecordKey,
  basename: string,
  clearSize: number,
  writeWith: SecretRecordProducer,
  write: (chunk: Buffer) => Effect.Effect<void, Error>,
) {
  const { header, cipher } = yield* Effect.try({
    try: () => recordCipher(key, basename, boundedSize(BigInt(clearSize))),
    catch: (cause) =>
      isSecretStoreFormatError(cause)
        ? cause
        : new SecretStoreFormatError({ reason: "record_too_large" }),
  });
  let written = 0;
  yield* write(header);
  // Chunk work shares the enclosing record span.
  yield* writeWith(
    Effect.fnUntraced(function* (chunk: Uint8Array) {
      written += chunk.byteLength;
      if (written > clearSize)
        return yield* new SecretStoreFormatError({ reason: "record_corrupt" });
      for (let offset = 0; offset < chunk.length; offset += CHUNK_BYTES) {
        const encrypted = cipher.update(chunk.subarray(offset, offset + CHUNK_BYTES));
        yield* write(encrypted).pipe(Effect.ensuring(Effect.sync(() => encrypted.fill(0))));
      }
    }),
  );
  if (written !== clearSize) return yield* new SecretStoreFormatError({ reason: "record_corrupt" });
  cipher.final().fill(0);
  yield* write(cipher.getAuthTag());
}, Effect.uninterruptible);

export async function authenticateRecord(
  key: HostRecordKey,
  basename: string,
  sealed: RecordSource,
  consume?: RecordSink,
): Promise<RecordFingerprint> {
  const header = Buffer.alloc(HEADER_BYTES);
  await readExact(sealed, header, 0);
  const size = header.readBigUInt64BE(33);
  if (
    !header.subarray(0, 5).equals(MAGIC) ||
    !header.subarray(5, 21).equals(Buffer.from(key.id.replaceAll("-", ""), "hex")) ||
    BigInt(HEADER_BYTES + TAG_BYTES) + size !== sealed.size
  ) {
    throw new SecretStoreFormatError({ reason: "record_corrupt" });
  }
  const clearSize = boundedSize(size);
  const tag = Buffer.alloc(TAG_BYTES);
  await readExact(sealed, tag, HEADER_BYTES + clearSize);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key.bytes, header.subarray(21, 33));
  decipher.setAAD(aad(header, basename));
  decipher.setAuthTag(tag);
  const digest = NodeCrypto.createHash("sha256");
  const accept = async (clear: Buffer) => {
    try {
      digest.update(clear);
      await consume?.(clear);
    } finally {
      clear.fill(0);
    }
  };
  await streamBytes(sealed, HEADER_BYTES, clearSize, async (chunk) =>
    accept(decipher.update(chunk)),
  );
  let final: Buffer;
  try {
    final = decipher.final();
  } catch {
    throw new SecretStoreFormatError({ reason: "record_corrupt" });
  }
  await accept(final);
  return { basename, clearDigest: digest.digest("hex"), clearSize };
}

export async function fingerprintClearRecord(
  basename: string,
  source: RecordSource,
  copy?: RecordSink,
): Promise<RecordFingerprint> {
  const clearSize = boundedSize(source.size);
  const digest = NodeCrypto.createHash("sha256");
  await streamBytes(source, 0, clearSize, async (chunk) => {
    digest.update(chunk);
    await copy?.(chunk);
  });
  return { basename, clearDigest: digest.digest("hex"), clearSize };
}

export function manifestDigest(records: ReadonlyArray<RecordFingerprint>): string {
  const tuples = records
    .toSorted((left, right) =>
      left.basename < right.basename ? -1 : left.basename > right.basename ? 1 : 0,
    )
    .map(({ basename, clearDigest, clearSize }) => [basename, clearDigest, clearSize]);
  return `sha256:${NodeCrypto.createHash("sha256").update(JSON.stringify(tuples)).digest("hex")}`;
}
