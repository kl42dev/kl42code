// @effect-diagnostics nodeBuiltinImport:off -- Node's native crypto and streams implement the SEA-compatible archive envelope.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const MAGIC = Buffer.from("T3BACKUP\x01");
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + NONCE_BYTES;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };

export class BackupCryptoError extends Schema.TaggedError<
  BackupCryptoError,
  { readonly brand: unique symbol }
>()("BackupCryptoError", {
  reason: Schema.Literals(["format", "authentication", "read", "write", "exists", "aborted"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "format":
        return "The backup archive header is invalid or uses an unsupported version.";
      case "authentication":
        return "Could not authenticate the backup. Check the passphrase and archive.";
      case "aborted":
        return "Backup authentication was interrupted.";
      case "read":
        return "Could not read the backup archive.";
      case "write":
        return "Could not write the backup archive. Check permissions and available disk space.";
      case "exists":
        return "An archive already exists at that path. Choose a new destination.";
    }
  }
}

const isBackupCryptoError = Schema.is(BackupCryptoError);

function deriveKey(passphrase: Redacted.Redacted, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    NodeCrypto.scrypt(Redacted.value(passphrase), salt, 32, SCRYPT, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function writeBackupArchive(
  destination: string,
  passphrase: Redacted.Redacted,
  tar: AsyncIterable<Buffer>,
  signal?: AbortSignal,
): Promise<void> {
  const salt = NodeCrypto.randomBytes(SALT_BYTES);
  const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
  const header = Buffer.concat([MAGIC, salt, nonce]);
  const key = await deriveKey(passphrase, salt);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  key.fill(0);
  cipher.setAAD(header);

  await NodeStreamPromises.pipeline(
    tar,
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
}

async function readAt(file: NodeFSP.FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new BackupCryptoError({ reason: "format" });
  return buffer;
}

async function readEnvelope(input: NodeFSP.FileHandle) {
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size <= HEADER_BYTES + TAG_BYTES) {
      throw new BackupCryptoError({ reason: "format" });
    }
    const tagOffset = stat.size - TAG_BYTES;
    const header = await readAt(input, HEADER_BYTES, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new BackupCryptoError({ reason: "format" });
    }
    return { header, tagOffset, tag: await readAt(input, TAG_BYTES, tagOffset) };
  } catch (cause) {
    if (isBackupCryptoError(cause)) throw cause;
    throw new BackupCryptoError({ reason: "read", cause });
  }
}

function refuseAbortedAuthentication(signal?: AbortSignal) {
  if (signal?.aborted) throw new BackupCryptoError({ reason: "aborted", cause: signal.reason });
}

export async function authenticateBackupArchive(
  archive: string,
  passphrase: Redacted.Redacted,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  refuseAbortedAuthentication(signal);
  const { O_RDONLY, O_NONBLOCK } = NodeFS.constants;
  const input = await NodeFSP.open(archive, O_RDONLY | O_NONBLOCK).catch((cause) => {
    throw new BackupCryptoError({ reason: "read", cause });
  });
  try {
    const { header, tagOffset, tag } = await readEnvelope(input);
    refuseAbortedAuthentication(signal);
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
    const nonce = header.subarray(MAGIC.length + SALT_BYTES);
    const key = await deriveKey(passphrase, salt);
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
