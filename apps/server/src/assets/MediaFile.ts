// @effect-diagnostics nodeBuiltinImport:off - FileSystem does not expose no-follow
// or non-blocking open flags, and checked opens must keep the validated descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Kernel open flags and /proc/self/fd belong to the live host kernel, not simulated path platforms.
export const MediaFileKernelPlatform = Context.Reference<NodeJS.Platform>(
  "t3/assets/MediaFile/KernelPlatform",
  { defaultValue: () => HostProcess.Platform.defaultValue() },
);

import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  type SkillTreeNative,
} from "../skills/skillTreeNative.ts";

// macOS O_NOFOLLOW_ANY refuses symbolic links in any path component, not only the leaf.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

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
  readonly isProtectedCanonicalPath: (canonicalPath: string) => boolean;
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
  readonly readable: boolean;
  readonly canonicalPath: string;
}

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const isRefusedOpenErrno = (code: string | undefined): boolean =>
  code === "ELOOP" || code === "ENXIO" || code === "EWOULDBLOCK" || code === "EISDIR";

const isPermissionErrno = (code: string | undefined): boolean =>
  code === "EACCES" || code === "EPERM";

// macOS XNU rejects O_NOFOLLOW | O_NOFOLLOW_ANY with EINVAL; O_NOFOLLOW_ANY rejects both leaf and ancestor links.
const noFollowFlagsForPlatform = (platform: NodeJS.Platform): number =>
  (platform === "darwin" ? DARWIN_O_NOFOLLOW_ANY : (NodeFS.constants.O_NOFOLLOW ?? 0)) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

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
  if (identityOrOptions === undefined) return {};
  if ("device" in identityOrOptions && "inode" in identityOrOptions) {
    return { identity: identityOrOptions };
  }
  return identityOrOptions;
};

const isSafeLeafName = (name: string): boolean =>
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\0") &&
  Buffer.from(name).toString() === name;

const verifyOpenedDescriptor = async (
  filePath: string,
  handle: NodeFSP.FileHandle,
  platform: NodeJS.Platform,
  kind: "file" | "directory",
  identity: MediaFileIdentity | undefined,
): Promise<OpenMediaFile | null> => {
  let accepted = false;
  try {
    if (platform === "linux") {
      let procTarget: string;
      try {
        procTarget = await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`);
      } catch {
        return null;
      }
      if (procTarget !== filePath) {
        return null;
      }
    }
    const info = await handle.stat({ bigint: true });
    const kindOk = kind === "file" ? info.isFile() : info.isDirectory();
    if (!kindOk || info.ino === 0n || !matchesIdentity(info, identity)) {
      return null;
    }
    if (platform === "win32") {
      if ((await realpathLikeFileSystem(filePath)) !== filePath) {
        return null;
      }
      const after = await NodeFSP.lstat(filePath, { bigint: true });
      const afterKindOk = kind === "file" ? after.isFile() : after.isDirectory();
      if (!afterKindOk || info.dev !== after.dev || info.ino !== after.ino) {
        return null;
      }
    }
    accepted = true;
    return { handle, info };
  } finally {
    if (!accepted) {
      await handle.close().catch(() => undefined);
    }
  }
};

/** Opens a canonical regular file without following symbolic links in any component. */
export const openMediaFile = Effect.fn("openMediaFile")(function* (
  filePath: string,
  identityOrOptions?: MediaFileIdentity | OpenMediaFileOptions,
) {
  const { identity, guard } = normalizeOpenOptions(identityOrOptions);
  if (guard !== undefined && guard.isProtectedCanonicalPath(filePath)) {
    return null;
  }
  const platform = yield* MediaFileKernelPlatform;
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (): Promise<OpenMediaFile | null> => {
        let handle: NodeFSP.FileHandle;
        try {
          handle = await NodeFSP.open(
            filePath,
            NodeFS.constants.O_RDONLY | noFollowFlagsForPlatform(platform),
          );
        } catch (cause) {
          if (isRefusedOpenErrno(errnoCodeOf(cause))) return null;
          throw cause;
        }
        return verifyOpenedDescriptor(filePath, handle, platform, "file", identity);
      },
      catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
    }),
    (file) => (file ? closeHandleQuietly(file.handle) : Effect.void),
  );
});

/** Opens a canonical directory without following symbolic links in any component. */
export const openCheckedDirectory = Effect.fn("openCheckedDirectory")(function* (
  canonicalDirectory: string,
  options?: { readonly guard?: OpenMediaFileGuard | undefined },
) {
  if (options?.guard !== undefined && options.guard.isProtectedCanonicalPath(canonicalDirectory)) {
    return null;
  }
  const platform = yield* MediaFileKernelPlatform;
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (): Promise<OpenMediaFile | null> => {
        let handle: NodeFSP.FileHandle;
        try {
          handle = await NodeFSP.open(
            canonicalDirectory,
            NodeFS.constants.O_RDONLY |
              (NodeFS.constants.O_DIRECTORY ?? 0) |
              noFollowFlagsForPlatform(platform),
          );
        } catch (cause) {
          const code = errnoCodeOf(cause);
          if (isRefusedOpenErrno(code) || code === "ENOTDIR") return null;
          throw cause;
        }
        return verifyOpenedDescriptor(canonicalDirectory, handle, platform, "directory", undefined);
      },
      catch: (cause) => new MediaFileOpenError({ path: canonicalDirectory, cause }),
    }),
    (dir) => (dir ? closeHandleQuietly(dir.handle) : Effect.void),
  );
});

const openExistingWritableHandle = async (
  filePath: string,
  noFollowFlags: number,
): Promise<{ readonly handle: NodeFSP.FileHandle; readonly readable: boolean } | "refused"> => {
  try {
    const handle = await NodeFSP.open(filePath, NodeFS.constants.O_RDWR | noFollowFlags);
    return { handle, readable: true };
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (isRefusedOpenErrno(code)) return "refused";
    if (!isPermissionErrno(code)) throw cause;
  }
  try {
    const handle = await NodeFSP.open(filePath, NodeFS.constants.O_WRONLY | noFollowFlags);
    return { handle, readable: false };
  } catch (cause) {
    if (isRefusedOpenErrno(errnoCodeOf(cause))) return "refused";
    throw cause;
  }
};

/**
 * Checked writable descriptor open for an existing canonical file without pre-check truncation.
 * Falls back from `O_RDWR` to `O_WRONLY` under the same descriptor proof for write-only files.
 */
export const openWritableMediaFile = Effect.fn("openWritableMediaFile")(function* (
  filePath: string,
  options: {
    readonly mode?: "existing" | undefined;
    readonly identity?: MediaFileIdentity | undefined;
    readonly guard?: OpenMediaFileGuard | undefined;
  } = {},
) {
  const { identity, guard } = options;
  if (guard !== undefined && guard.isProtectedCanonicalPath(filePath)) {
    return null;
  }
  const platform = yield* MediaFileKernelPlatform;
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (): Promise<OpenWritableMediaFile | null> => {
        const opened = await openExistingWritableHandle(
          filePath,
          noFollowFlagsForPlatform(platform),
        );
        if (opened === "refused") return null;
        const verified = await verifyOpenedDescriptor(
          filePath,
          opened.handle,
          platform,
          "file",
          identity,
        );
        return verified === null
          ? null
          : { ...verified, created: false, readable: opened.readable, canonicalPath: filePath };
      },
      catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
    }),
    (file) => (file ? closeHandleQuietly(file.handle) : Effect.void),
  );
});

const closeNativeQuietly = (native: SkillTreeNative, fd: number): void => {
  try {
    native.close(fd);
  } catch {
    // Best-effort descriptor cleanup.
  }
};

const isNativeRefusal = (cause: unknown): boolean =>
  isSkillTreeNativeError(cause) && (cause.reason === "changed" || cause.reason === "invalid-name");

function runWithSkillTreeNative<A>(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  run: (native: SkillTreeNative) => A,
): { readonly status: "unsupported" } | { readonly status: "ran"; readonly value: A } {
  let session: ReturnType<typeof openSkillTreeNative>;
  try {
    session = openSkillTreeNative(platform, architecture);
  } catch (cause) {
    if (isSkillTreeNativeError(cause) && cause.reason === "unsupported") {
      return { status: "unsupported" };
    }
    throw cause;
  }
  try {
    return { status: "ran", value: run(session.native) };
  } finally {
    session[Symbol.dispose]();
  }
}

/** Writes every byte to a raw native file descriptor, retrying short writes. */
export function writeAllNativeFd(native: SkillTreeNative, fd: number, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.byteLength;) {
    const written = Number(native.write(fd, bytes.subarray(offset)));
    if (written <= 0) throw new Error("Short write to native file descriptor.");
    offset += written;
  }
}

/** Reads up to `maxBytes` from a raw native file descriptor. */
export function readAllNativeFd(native: SkillTreeNative, fd: number, maxBytes: number): Uint8Array {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (total < maxBytes) {
    const buf = new Uint8Array(Math.min(65536, maxBytes - total));
    const read = Number(native.read(fd, buf));
    if (read <= 0) break;
    chunks.push(buf.subarray(0, read));
    total += read;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * Opens the deepest existing canonical ancestor by R-L2-A, creates only the missing tail
 * relative to held descriptors via `skillTreeNative`, and runs `use` while holding the parent fd.
 */
export const withCheckedDirectoryTail = Effect.fn("withCheckedDirectoryTail")(function* <A>(
  options: {
    readonly canonicalDirectory: string;
    readonly guard?: OpenMediaFileGuard | undefined;
    readonly validatePath?: ((canonicalPath: string) => boolean) | undefined;
  },
  use: (dir: {
    readonly fd: number;
    readonly native: SkillTreeNative;
    readonly canonicalDirectory: string;
  }) => A,
) {
  const { canonicalDirectory, guard, validatePath } = options;
  const platform = HostProcess.Platform.defaultValue();
  const architecture = HostProcess.Architecture.defaultValue();
  if (platform === "win32") return { status: "unsupported" } as const;

  const discovered = yield* Effect.tryPromise({
    try: async () => {
      const missingTail: Array<string> = [];
      let cursor = canonicalDirectory;
      while (true) {
        try {
          return { existingRoot: await NodeFSP.realpath(cursor), cursor, missingTail };
        } catch (cause) {
          const code = errnoCodeOf(cause);
          if (code === "ENOTDIR") return null;
          if (code !== "ENOENT") throw cause;
          const parent = NodePath.dirname(cursor);
          if (parent === cursor) return null;
          missingTail.unshift(NodePath.basename(cursor));
          cursor = parent;
        }
      }
    },
    catch: (cause) => new MediaFileOpenError({ path: canonicalDirectory, cause }),
  });

  const allowed = (candidate: string): boolean =>
    !(guard !== undefined && guard.isProtectedCanonicalPath(candidate)) &&
    (validatePath === undefined || validatePath(candidate));

  if (
    discovered === null ||
    discovered.existingRoot !== discovered.cursor ||
    !allowed(discovered.existingRoot)
  ) {
    return { status: "refused" } as const;
  }
  let plannedPath = discovered.existingRoot;
  for (const segment of discovered.missingTail) {
    plannedPath = NodePath.join(plannedPath, segment);
    if (!isSafeLeafName(segment) || !allowed(plannedPath)) return { status: "refused" } as const;
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const baseDir = yield* openCheckedDirectory(discovered.existingRoot, { guard });
      if (baseDir === null) return { status: "refused" } as const;

      return yield* Effect.try({
        try: () => {
          const ran = runWithSkillTreeNative(platform, architecture, (native) => {
            const openedChildFds: Array<number> = [];
            try {
              let currentFd = baseDir.handle.fd;
              for (const segment of discovered.missingTail) {
                try {
                  native.mkdir(currentFd, segment);
                } catch (cause) {
                  if (isNativeRefusal(cause)) return { status: "refused" } as const;
                  if (!isSkillTreeNativeError(cause) || cause.reason !== "exists") throw cause;
                }
                let nextFd: number;
                try {
                  nextFd = native.openDirectory(currentFd, segment);
                } catch (cause) {
                  if (isNativeRefusal(cause)) return { status: "refused" } as const;
                  throw cause;
                }
                openedChildFds.push(nextFd);
                currentFd = nextFd;
              }
              return {
                status: "ok",
                value: use({ fd: currentFd, native, canonicalDirectory }),
              } as const;
            } finally {
              for (let i = openedChildFds.length - 1; i >= 0; i -= 1) {
                closeNativeQuietly(native, openedChildFds[i]!);
              }
            }
          });
          return ran.status === "unsupported" ? ran : ran.value;
        },
        catch: (cause) => new MediaFileOpenError({ path: canonicalDirectory, cause }),
      });
    }),
  );
});

/** Exclusively creates and writes a file relative to a held, proved parent directory descriptor. */
export const createExclusiveFileInCheckedDirectory = Effect.fn(
  "createExclusiveFileInCheckedDirectory",
)(function* (
  canonicalFilePath: string,
  bytes: Uint8Array,
  options: {
    readonly guard?: OpenMediaFileGuard | undefined;
    readonly validatePath?: ((canonicalPath: string) => boolean) | undefined;
    readonly mode?: number | undefined;
  } = {},
) {
  const leafName = NodePath.basename(canonicalFilePath);
  if (
    !isSafeLeafName(leafName) ||
    (options.guard !== undefined && options.guard.isProtectedCanonicalPath(canonicalFilePath)) ||
    (options.validatePath !== undefined && !options.validatePath(canonicalFilePath))
  ) {
    return { status: "refused" } as const;
  }

  const outcome = yield* withCheckedDirectoryTail(
    {
      canonicalDirectory: NodePath.dirname(canonicalFilePath),
      guard: options.guard,
      validatePath: options.validatePath,
    },
    ({ fd, native }) => {
      let fileFd: number;
      try {
        fileFd = native.create(fd, leafName, options.mode ?? 0o666);
      } catch (cause) {
        if (isSkillTreeNativeError(cause) && cause.reason === "exists") return "exists" as const;
        if (isNativeRefusal(cause)) return "refused" as const;
        throw cause;
      }
      try {
        writeAllNativeFd(native, fileFd, bytes);
        return "created" as const;
      } finally {
        closeNativeQuietly(native, fileFd);
      }
    },
  );
  return outcome.status === "ok" ? { status: outcome.value } : outcome;
});

/** Unlinks a file or empty directory relative to a held, proved parent directory descriptor. */
export const unlinkInCheckedDirectory = Effect.fn("unlinkInCheckedDirectory")(function* (
  canonicalPath: string,
  options: {
    readonly guard?: OpenMediaFileGuard | undefined;
    readonly kind?: "file" | "directory" | undefined;
    readonly expectedStat?: {
      readonly dev: bigint;
      readonly ino: bigint;
      readonly size?: bigint | undefined;
      readonly mtimeNs?: bigint | undefined;
    };
  } = {},
) {
  const kind = options.kind ?? "file";
  const leafName = NodePath.basename(canonicalPath);
  if (
    !isSafeLeafName(leafName) ||
    (options.guard !== undefined && options.guard.isProtectedCanonicalPath(canonicalPath))
  ) {
    return { status: "refused" } as const;
  }
  const platform = HostProcess.Platform.defaultValue();
  const architecture = HostProcess.Architecture.defaultValue();
  if (platform === "win32") return { status: "unsupported" } as const;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const parent = yield* openCheckedDirectory(NodePath.dirname(canonicalPath), {
        guard: options.guard,
      });
      if (parent === null) return { status: "refused" } as const;
      return yield* Effect.try({
        try: () => {
          const ran = runWithSkillTreeNative(platform, architecture, (native) => {
            if (options.expectedStat !== undefined) {
              const stat = native.statAt(parent.handle.fd, leafName);
              if (stat === null) return { status: "missing" } as const;
              const exp = options.expectedStat;
              if (
                stat.kind !== kind ||
                stat.dev !== exp.dev ||
                stat.ino !== exp.ino ||
                (exp.size !== undefined && stat.size !== exp.size) ||
                (exp.mtimeNs !== undefined && stat.mtime !== exp.mtimeNs)
              ) {
                return { status: "changed" } as const;
              }
            }
            try {
              native.unlink(parent.handle.fd, leafName, kind);
              return { status: "removed" } as const;
            } catch (cause) {
              if (isSkillTreeNativeError(cause)) {
                if (cause.reason === "missing") return { status: "missing" } as const;
                if (cause.reason === "exists") return { status: "not-empty" } as const;
                if (isNativeRefusal(cause)) return { status: "changed" } as const;
              }
              throw cause;
            }
          });
          return ran.status === "unsupported" ? ran : ran.value;
        },
        catch: (cause) => new MediaFileOpenError({ path: canonicalPath, cause }),
      });
    }),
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
      if (maxBytes <= 0) return new Uint8Array(0);
      const buffer = new Uint8Array(maxBytes);
      let offset = 0;
      while (offset < maxBytes) {
        const { bytesRead } = await file.handle.read(buffer, offset, maxBytes - offset, offset);
        if (bytesRead <= 0) break;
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
