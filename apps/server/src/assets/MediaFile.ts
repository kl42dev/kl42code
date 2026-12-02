// @effect-diagnostics nodeBuiltinImport:off - FileSystem does not expose no-follow
// or non-blocking open flags, and checked opens must keep the validated descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProtectedFileIdentity } from "../auth/serverInternalPaths.ts";

class MediaFileOpenError extends Schema.TaggedError<MediaFileOpenError>()("MediaFileOpenError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to open media file '${this.path}'.`;
  }
}

class MediaFileReadError extends Schema.TaggedError<MediaFileReadError>()("MediaFileReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read media file '${this.path}'.`;
  }
}

class MediaFileStatError extends Schema.TaggedError<MediaFileStatError>()("MediaFileStatError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read metadata for media file '${this.path}'.`;
  }
}

export interface MediaFileIdentity {
  readonly device: string;
  readonly inode: string;
}

export interface OpenMediaFileGuard {
  readonly isProtectedPath: (filePath: string) => Effect.Effect<boolean>;
  readonly isProtectedOpenedFile: (
    canonicalPath: string,
    info: ProtectedFileIdentity,
  ) => Effect.Effect<boolean>;
}

export interface OpenMediaFileOptions {
  readonly identity?: MediaFileIdentity | undefined;
  readonly guard?: OpenMediaFileGuard | undefined;
}

export interface OpenMediaFile {
  readonly handle: NodeFSP.FileHandle;
  readonly info: NodeFS.BigIntStats;
}

export interface OpenWritableMediaFile extends OpenMediaFile {
  readonly created: boolean;
  readonly canonicalPath: string;
}

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const isRefusedOpenErrno = (code: string | undefined): boolean =>
  code === "ELOOP" || code === "ENXIO" || code === "EWOULDBLOCK" || code === "EISDIR";

const realpathLikeFileSystem = (filePath: string) =>
  new Promise<string>((resolve, reject) => {
    NodeFS.realpath(filePath, (error, resolved) => (error ? reject(error) : resolve(resolved)));
  });

const matchesIdentity = (
  stat: { readonly dev: bigint; readonly ino: bigint },
  identity: MediaFileIdentity | undefined,
): boolean =>
  identity === undefined ||
  (stat.dev.toString() === identity.device && stat.ino.toString() === identity.inode);

const closeHandleQuietly = (handle: NodeFSP.FileHandle) =>
  Effect.promise(() => handle.close().catch(() => undefined));

const normalizeOpenOptions = (
  identityOrOptions?: MediaFileIdentity | OpenMediaFileOptions,
): OpenMediaFileOptions => {
  if (identityOrOptions === undefined) {
    return {};
  }
  if ("device" in identityOrOptions && "inode" in identityOrOptions) {
    return { identity: identityOrOptions };
  }
  return identityOrOptions;
};

/** Captures a regular non-symlink file's `(device, inode)` proof before a checked open. */
export const captureMediaFileIdentity = Effect.fn("captureMediaFileIdentity")(function* (
  filePath: string,
) {
  return yield* Effect.promise(async (): Promise<MediaFileIdentity | null> => {
    try {
      const stat = await NodeFSP.lstat(filePath, { bigint: true });
      if (!stat.isFile() || stat.ino === 0n) {
        return null;
      }
      return { device: stat.dev.toString(), inode: stat.ino.toString() };
    } catch {
      return null;
    }
  });
});

interface VerifiedRawOpen {
  readonly handle: NodeFSP.FileHandle;
  readonly info: NodeFS.BigIntStats;
  readonly nativeCanonical: string;
}

const verifyOpenedDescriptor = async (
  filePath: string,
  handle: NodeFSP.FileHandle,
  before: NodeFS.BigIntStats | undefined,
  identity: MediaFileIdentity | undefined,
): Promise<VerifiedRawOpen | null> => {
  let accepted = false;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.ino === 0n) {
      return null;
    }
    if (before !== undefined && (info.dev !== before.dev || info.ino !== before.ino)) {
      return null;
    }
    if (!matchesIdentity(info, identity)) {
      return null;
    }
    // Match FileSystem.realPath's JS behavior; native realpath expands Windows 8.3 names too.
    if ((await realpathLikeFileSystem(filePath)) !== filePath) {
      return null;
    }
    const nativeCanonical = await NodeFSP.realpath(filePath);
    const after = await NodeFSP.lstat(filePath, { bigint: true });
    if (!after.isFile() || info.dev !== after.dev || info.ino !== after.ino) {
      return null;
    }
    accepted = true;
    return { handle, info, nativeCanonical };
  } finally {
    if (!accepted) {
      await handle.close().catch(() => undefined);
    }
  }
};

export const openMediaFile = Effect.fn("openMediaFile")(function* (
  filePath: string,
  identityOrOptions?: MediaFileIdentity | OpenMediaFileOptions,
) {
  const { identity, guard } = normalizeOpenOptions(identityOrOptions);
  if (guard !== undefined && (yield* guard.isProtectedPath(filePath))) {
    return null;
  }
  return yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const opened = yield* Effect.tryPromise({
        try: async (): Promise<VerifiedRawOpen | null> => {
          const before = await NodeFSP.lstat(filePath, { bigint: true });
          if (!before.isFile() || before.ino === 0n) {
            return null;
          }
          if (!matchesIdentity(before, identity)) {
            return null;
          }

          // Windows lacks these flags; the descriptor/path identity checks still apply.
          let handle: NodeFSP.FileHandle;
          try {
            handle = await NodeFSP.open(
              filePath,
              NodeFS.constants.O_RDONLY |
                (NodeFS.constants.O_NOFOLLOW ?? 0) |
                (NodeFS.constants.O_NONBLOCK ?? 0),
            );
          } catch (cause) {
            if (isRefusedOpenErrno(errnoCodeOf(cause))) {
              return null;
            }
            throw cause;
          }
          return verifyOpenedDescriptor(filePath, handle, before, identity);
        },
        catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
      });
      if (opened === null) {
        return null;
      }
      if (guard !== undefined) {
        const isProtected = yield* guard
          .isProtectedOpenedFile(opened.nativeCanonical, opened.info)
          .pipe(Effect.onInterrupt(() => closeHandleQuietly(opened.handle)));
        if (isProtected) {
          yield* closeHandleQuietly(opened.handle);
          return null;
        }
      }
      return { handle: opened.handle, info: opened.info } satisfies OpenMediaFile;
    }),
    (file) => (file ? closeHandleQuietly(file.handle) : Effect.void),
  );
});

/**
 * Checked writable descriptor open without pre-check truncation.
 * Existing files open with `O_RDWR | O_NOFOLLOW | O_NONBLOCK` (never `O_TRUNC`) and are proved
 * regular, canonical, and outside protected roots/identities before the caller mutates them.
 */
export const openWritableMediaFile = Effect.fn("openWritableMediaFile")(function* (
  filePath: string,
  options: {
    readonly mode: "existing" | "create-or-overwrite";
    readonly identity?: MediaFileIdentity | undefined;
    readonly guard?: OpenMediaFileGuard | undefined;
  },
) {
  const { mode, identity, guard } = options;
  if (guard !== undefined && (yield* guard.isProtectedPath(filePath))) {
    return null;
  }

  return yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const opened = yield* Effect.tryPromise({
        try: async (): Promise<(VerifiedRawOpen & { readonly created: boolean }) | null> => {
          const openFlags =
            NodeFS.constants.O_RDWR |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0);

          if (mode === "existing") {
            const before = await NodeFSP.lstat(filePath, { bigint: true });
            if (!before.isFile() || before.ino === 0n || !matchesIdentity(before, identity)) {
              return null;
            }
            let handle: NodeFSP.FileHandle;
            try {
              handle = await NodeFSP.open(filePath, openFlags);
            } catch (cause) {
              if (isRefusedOpenErrno(errnoCodeOf(cause))) {
                return null;
              }
              throw cause;
            }
            const verified = await verifyOpenedDescriptor(filePath, handle, before, identity);
            return verified === null ? null : { ...verified, created: false };
          }

          // create-or-overwrite: try existing file first without O_TRUNC so a swapped target is
          // never truncated before descriptor and canonical-path verification succeeds.
          let existingHandle: NodeFSP.FileHandle | null = null;
          try {
            existingHandle = await NodeFSP.open(filePath, openFlags);
          } catch (cause) {
            const code = errnoCodeOf(cause);
            if (isRefusedOpenErrno(code)) {
              return null;
            }
            if (code !== "ENOENT") {
              throw cause;
            }
          }

          if (existingHandle !== null) {
            const verified = await verifyOpenedDescriptor(
              filePath,
              existingHandle,
              undefined,
              identity,
            );
            return verified === null ? null : { ...verified, created: false };
          }

          const parentDir = NodePath.dirname(filePath);
          if ((await realpathLikeFileSystem(parentDir)) !== parentDir) {
            return null;
          }

          const createFlags =
            NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0);
          let createdHandle: NodeFSP.FileHandle;
          try {
            createdHandle = await NodeFSP.open(filePath, createFlags);
          } catch (cause) {
            if (isRefusedOpenErrno(errnoCodeOf(cause))) {
              return null;
            }
            throw cause;
          }
          const verified = await verifyOpenedDescriptor(
            filePath,
            createdHandle,
            undefined,
            identity,
          );
          return verified === null ? null : { ...verified, created: true };
        },
        catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
      });

      if (opened === null) {
        return null;
      }

      if (guard !== undefined) {
        const isProtected = yield* guard
          .isProtectedOpenedFile(opened.nativeCanonical, opened.info)
          .pipe(Effect.onInterrupt(() => closeHandleQuietly(opened.handle)));
        if (isProtected) {
          yield* closeHandleQuietly(opened.handle);
          return null;
        }
      }

      return {
        handle: opened.handle,
        info: opened.info,
        created: opened.created,
        canonicalPath: opened.nativeCanonical,
      } satisfies OpenWritableMediaFile;
    }),
    (file) => (file ? closeHandleQuietly(file.handle) : Effect.void),
  );
});

/** Identity, size and nanosecond times, so it moves whenever the file is edited or replaced. */
export const mediaFileRevision = (info: NodeFS.BigIntStats) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

/** Follows links, as serving the path does. Null when nothing can be read there. */
export const readFileRevision = (filePath: string) =>
  Effect.promise(() =>
    NodeFSP.stat(filePath, { bigint: true }).then(mediaFileRevision, () => null),
  );

export const readMediaFileHeader = (filePath: string, file: OpenMediaFile, byteCount: number) =>
  Effect.tryPromise({
    try: async () => {
      const buffer = new Uint8Array(byteCount);
      const { bytesRead } = await file.handle.read(buffer, 0, byteCount, 0);
      return buffer.subarray(0, bytesRead);
    },
    catch: (cause) => new MediaFileReadError({ path: filePath, cause }),
  });

/** Reads up to `maxBytes` from a checked open descriptor starting at offset 0, handling short reads. */
export const readMediaFileBytes = (filePath: string, file: OpenMediaFile, maxBytes: number) =>
  Effect.tryPromise({
    try: async () => {
      if (maxBytes <= 0) {
        return new Uint8Array(0);
      }
      const buffer = new Uint8Array(maxBytes);
      let offset = 0;
      while (offset < maxBytes) {
        const { bytesRead } = await file.handle.read(buffer, offset, maxBytes - offset, offset);
        if (bytesRead <= 0) {
          break;
        }
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    },
    catch: (cause) => new MediaFileReadError({ path: filePath, cause }),
  });

export const statMediaFile = Effect.fn("statMediaFile")(function* (
  filePath: string,
  file: OpenMediaFile,
) {
  return yield* Effect.tryPromise({
    try: () => file.handle.stat({ bigint: true }),
    catch: (cause) => new MediaFileStatError({ path: filePath, cause }),
  });
});

export const streamMediaFile = (file: OpenMediaFile, offset: bigint, bytesToRead: bigint) => {
  const start = Number(offset);
  const end = Number(offset + bytesToRead - 1n);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  return NodeStream.fromReadable<Uint8Array>({
    evaluate: () =>
      file.handle.createReadStream({
        autoClose: false,
        start,
        end,
      }),
  });
};
