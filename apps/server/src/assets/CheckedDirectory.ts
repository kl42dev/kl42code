// @effect-diagnostics nodeBuiltinImport:off - Held-parent directory mutations use native
// descriptor syscalls relative to checked directory handles.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  type SkillTreeNative,
} from "../skills/skillTreeNative.ts";
import {
  MediaFileKernelPlatform,
  MediaFileOpenError,
  openCheckedDirectory,
  type OpenMediaFileGuard,
} from "./MediaFile.ts";

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const isSafeLeafName = (name: string): boolean =>
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\0") &&
  Buffer.from(name).toString() === name;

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
    readonly directoryMode?: number | undefined;
  },
  use: (dir: {
    readonly fd: number;
    readonly native: SkillTreeNative;
    readonly canonicalDirectory: string;
  }) => A,
) {
  const { canonicalDirectory, guard, validatePath, directoryMode = 0o700 } = options;
  const platform = HostProcess.Platform.defaultValue();
  const architecture = HostProcess.Architecture.defaultValue();
  if (platform === "win32") {
    if (guard?.isProtectedMutationParentPath !== undefined) {
      let cursor = canonicalDirectory;
      while (true) {
        if (guard.isProtectedMutationParentPath(cursor)) {
          return { status: "refused" } as const;
        }
        const exists = yield* Effect.promise(() =>
          NodeFSP.lstat(cursor).then(
            () => true,
            () => false,
          ),
        );
        if (exists) break;
        const parent = NodePath.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    return { status: "unsupported" } as const;
  }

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
    !allowed(discovered.existingRoot) ||
    guard?.isProtectedMutationParentPath?.(discovered.existingRoot) === true ||
    guard?.isProtectedMutationParentPath?.(canonicalDirectory) === true
  ) {
    return { status: "refused" } as const;
  }
  let plannedPath = discovered.existingRoot;
  for (const segment of discovered.missingTail) {
    plannedPath = NodePath.join(plannedPath, segment);
    if (
      !isSafeLeafName(segment) ||
      !allowed(plannedPath) ||
      guard?.isProtectedMutationParentPath?.(plannedPath) === true
    ) {
      return { status: "refused" } as const;
    }
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const baseDir = yield* openCheckedDirectory(discovered.existingRoot, { guard });
      if (baseDir === null || guard?.isProtectedMutationParentIdentity?.(baseDir.info) === true) {
        return { status: "refused" } as const;
      }

      return yield* Effect.try({
        try: () => {
          const ran = runWithSkillTreeNative(platform, architecture, (native) => {
            const openedChildFds: Array<number> = [];
            try {
              let currentFd = baseDir.handle.fd;
              for (const segment of discovered.missingTail) {
                try {
                  native.mkdir(currentFd, segment, directoryMode);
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
    readonly directoryMode?: number | undefined;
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
      directoryMode: options.directoryMode,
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

/** Stats a leaf entry without following symlinks relative to a held, proved parent directory descriptor. */
export const statInCheckedDirectory = Effect.fn("statInCheckedDirectory")(function* (
  canonicalPath: string,
  options: { readonly guard?: OpenMediaFileGuard | undefined } = {},
) {
  if (options.guard !== undefined && options.guard.isProtectedCanonicalPath(canonicalPath)) {
    return { status: "refused" } as const;
  }
  const platform = yield* MediaFileKernelPlatform;
  const architecture = HostProcess.Architecture.defaultValue();
  if (platform === "win32") return { status: "unsupported" } as const;

  const parentPath = NodePath.dirname(canonicalPath);
  if (parentPath === canonicalPath) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const rootDir = yield* openCheckedDirectory(canonicalPath, { guard: options.guard });
        if (rootDir === null) return { status: "refused" } as const;
        return {
          status: "ok",
          stat: {
            kind: "directory" as const,
            size: rootDir.info.size,
            dev: rootDir.info.dev,
            ino: rootDir.info.ino,
            mtime: rootDir.info.mtimeNs,
          },
        } as const;
      }),
    );
  }

  const leafName = NodePath.basename(canonicalPath);
  if (!isSafeLeafName(leafName)) return { status: "refused" } as const;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const parent = yield* openCheckedDirectory(parentPath, { guard: options.guard });
      if (parent === null) return { status: "refused" } as const;
      return yield* Effect.try({
        try: () => {
          const ran = runWithSkillTreeNative(platform, architecture, (native) => {
            const stat = native.statAt(parent.handle.fd, leafName);
            if (stat === null) return { status: "missing" } as const;
            if (stat.kind === "link") return { status: "refused" } as const;
            return { status: "ok", stat } as const;
          });
          return ran.status === "unsupported" ? ran : ran.value;
        },
        catch: (cause) => new MediaFileOpenError({ path: canonicalPath, cause }),
      });
    }),
  );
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
  const parentPath = NodePath.dirname(canonicalPath);
  if (
    !isSafeLeafName(leafName) ||
    (options.guard !== undefined &&
      (options.guard.isProtectedCanonicalPath(canonicalPath) ||
        options.guard.isProtectedMutationParentPath?.(parentPath) === true))
  ) {
    return { status: "refused" } as const;
  }
  const platform = HostProcess.Platform.defaultValue();
  const architecture = HostProcess.Architecture.defaultValue();
  if (platform === "win32") return { status: "unsupported" } as const;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const parent = yield* openCheckedDirectory(parentPath, {
        guard: options.guard,
      });
      if (
        parent === null ||
        options.guard?.isProtectedMutationParentIdentity?.(parent.info) === true
      ) {
        return { status: "refused" } as const;
      }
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
