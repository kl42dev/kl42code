// @effect-diagnostics nodeBuiltinImport:off
// The FileSystem service cannot lstat, hold a directory open, or pass O_NOFOLLOW(_ANY)/O_NONBLOCK.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  isPortablePackagePath,
  isPortablePathSegment,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  LibrarySensitiveFileError,
  LibrarySourceInvalidError,
  LibrarySourceLimitError,
  LibrarySourceReadError,
  LibraryUnsafeEntryError,
  type LibraryStorageError,
} from "./libraryErrors.ts";
import { sha256Digest } from "./libraryRevision.ts";

const SCAN_LIMITS = {
  files: 10_000,
  fileBytes: 32 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
  depth: 32,
} as const;

const EXCLUDED_NAMES = new Set([".git", ".DS_Store"]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env$/,
  /^\.env\.(?!example$|sample$|template$).+$/,
  /\.(?:pem|key|p12|pfx)$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/,
  /^\.(?:netrc|npmrc|pypirc)$/,
];

// Case-insensitive volumes serve `.ENV` as `.env`, so match the folded name, like the collision key.
export const isSensitiveName = (name: string) => {
  const folded = name.toLowerCase();
  return SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(folded));
};

// Darwin open(2) flag: ELOOP when any path component, the last included, is a symlink. Node does
// not export it, and the kernel rejects it combined with O_NOFOLLOW (EINVAL).
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

interface OpenDirectory {
  readonly handle: NodeFSP.FileHandle;
  /** Absolute, symlink-free path the directory had when it was checked. */
  readonly path: string;
}

/**
 * Names entries so every lookup resolves inside the directory that was checked, even if an
 * ancestor is later swapped for a link. Linux resolves through the held descriptor's /proc magic
 * link; Darwin re-walks the absolute path but refuses a symlink in any component. Node reaches no
 * equivalent primitive on other platforms, so the scan refuses them.
 */
const confinementFor = (platform: NodeJS.Platform) => {
  switch (platform) {
    case "linux":
      return {
        noFollow: NodeFS.constants.O_NOFOLLOW,
        lookupBase: (directory: OpenDirectory) => `/proc/self/fd/${directory.handle.fd}`,
      };
    case "darwin":
      return {
        noFollow: DARWIN_O_NOFOLLOW_ANY,
        lookupBase: (directory: OpenDirectory) => directory.path,
      };
    default:
      return null;
  }
};

const DIRECTORY_FLAGS = NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY;
// O_NONBLOCK keeps a FIFO swapped in after lstat from hanging the open.
const FILE_FLAGS = NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK;

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const sameEntry = (left: NodeFS.Stats, right: NodeFS.Stats) =>
  left.ino === right.ino && left.dev === right.dev;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The entry name, or null when its bytes are not UTF-8 and so cannot round-trip portably. */
const decodeName = (raw: Uint8Array): string | null => {
  try {
    return utf8.decode(raw);
  } catch {
    return null;
  }
};

/** Size and depth limits plus the case-insensitive namespace of the stored tree. */
export function isScannableFileTable(files: ReadonlyArray<LibraryRevisionFile>): boolean {
  if (files.length > SCAN_LIMITS.files) return false;
  const paths = new Map<string, { readonly path: string; readonly directory: boolean }>();
  let totalBytes = 0;
  for (const file of files) {
    if (file.size > SCAN_LIMITS.fileBytes) return false;
    totalBytes += file.size;
    if (totalBytes > SCAN_LIMITS.totalBytes) return false;
    let depth = 0;
    for (
      let slash = file.path.indexOf("/");
      slash !== -1;
      slash = file.path.indexOf("/", slash + 1)
    ) {
      const parent = file.path.slice(0, slash);
      depth += 1;
      if (depth > SCAN_LIMITS.depth) return false;
      const key = parent.toLowerCase();
      const previous = paths.get(key);
      if (previous && (!previous.directory || previous.path !== parent)) return false;
      if (!previous) paths.set(key, { path: parent, directory: true });
    }
    const key = file.path.toLowerCase();
    if (paths.has(key)) return false;
    paths.set(key, { path: file.path, directory: false });
  }
  return true;
}

export interface ScannedSource {
  readonly root: string;
  readonly files: ReadonlyArray<LibraryRevisionFile>;
  readonly excluded: ReadonlyArray<string>;
  readonly totalBytes: number;
  readonly manifestBytes: Uint8Array | null;
}

/**
 * Walks an explicit source directory without following links, leaving the checked directories,
 * executing, or reading files whose names suggest credentials. `onFile` sees exactly the bytes that
 * were hashed.
 */
export const scanSourceDirectory = Effect.fn("PackageLibrary.scanSourceDirectory")(function* (
  sourcePath: string,
  onFile?: (
    file: LibraryRevisionFile,
    bytes: Uint8Array,
  ) => Effect.Effect<void, LibraryStorageError>,
) {
  if (!NodePath.isAbsolute(sourcePath)) {
    return yield* new LibrarySourceInvalidError({ sourcePath, reason: "not-absolute" });
  }
  const confinement = confinementFor(yield* HostProcess.Platform);
  if (confinement === null) {
    return yield* new LibrarySourceInvalidError({ sourcePath, reason: "unsupported-platform" });
  }
  const root = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(sourcePath),
    catch: (cause): LibrarySourceInvalidError | LibrarySourceReadError =>
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? new LibrarySourceInvalidError({ sourcePath, reason: "not-found" })
        : new LibrarySourceReadError({ sourcePath, entryPath: ".", cause }),
  });
  const rootStat = yield* Effect.tryPromise({
    try: () => NodeFSP.stat(root),
    catch: (cause) => new LibrarySourceReadError({ sourcePath, entryPath: ".", cause }),
  });
  if (!rootStat.isDirectory()) {
    return yield* new LibrarySourceInvalidError({ sourcePath, reason: "not-directory" });
  }

  const files: Array<LibraryRevisionFile> = [];
  const excluded: Array<string> = [];
  const sensitive: Array<string> = [];
  const seenKeys = new Set<string>();
  let totalBytes = 0;
  let manifestBytes: Uint8Array | null = null;

  const fail = (entryPath: string, reason: LibraryUnsafeEntryError["reason"]) =>
    Effect.fail(new LibraryUnsafeEntryError({ sourcePath, entryPath, reason }));
  const readError = (entryPath: string) => (cause: unknown) =>
    new LibrarySourceReadError({ sourcePath, entryPath, cause });

  // A link, file, or nothing where a checked entry was means the tree changed under the scan.
  const openChecked = (target: string, flags: number, entryPath: string) =>
    Effect.tryPromise({
      try: () => NodeFSP.open(target, flags | confinement.noFollow),
      catch: (cause): LibraryUnsafeEntryError | LibrarySourceReadError => {
        const code = (cause as NodeJS.ErrnoException).code;
        return code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT"
          ? new LibraryUnsafeEntryError({ sourcePath, entryPath, reason: "changed-during-read" })
          : readError(entryPath)(cause);
      },
    });
  const statHandle = (handle: NodeFSP.FileHandle, entryPath: string) =>
    Effect.tryPromise({ try: () => handle.stat(), catch: readError(entryPath) });
  const close = (handle: NodeFSP.FileHandle) => Effect.promise(() => handle.close());

  const readRegularFile = (target: string, entryPath: string, expected: NodeFS.Stats) =>
    Effect.acquireUseRelease(
      openChecked(target, FILE_FLAGS, entryPath),
      (handle) =>
        Effect.gen(function* () {
          const opened = yield* statHandle(handle, entryPath);
          if (!opened.isFile() || !sameEntry(opened, expected)) {
            return yield* fail(entryPath, "changed-during-read");
          }
          if (opened.size > SCAN_LIMITS.fileBytes) {
            return yield* new LibrarySourceLimitError({ sourcePath, limit: "file-size" });
          }
          if (totalBytes + opened.size > SCAN_LIMITS.totalBytes) {
            return yield* new LibrarySourceLimitError({ sourcePath, limit: "total-size" });
          }
          // One spare byte reveals growth after fstat without ever reading past the bound.
          const buffer = new Uint8Array(opened.size + 1);
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, length, buffer.length - length, length),
              catch: readError(entryPath),
            });
            if (bytesRead === 0) break;
            length += bytesRead;
          }
          if (length !== opened.size) return yield* fail(entryPath, "changed-during-read");
          return {
            bytes: buffer.subarray(0, length),
            executable: (opened.mode & 0o111) !== 0,
          };
        }),
      close,
    );

  // Untraced: one call per directory, already covered by the scan's span.
  const walk: (
    directory: OpenDirectory,
    prefix: string,
    depth: number,
  ) => Effect.Effect<
    void,
    LibraryUnsafeEntryError | LibrarySourceLimitError | LibrarySourceReadError | LibraryStorageError
  > = Effect.fnUntraced(function* (directory: OpenDirectory, prefix: string, depth: number) {
    if (depth > SCAN_LIMITS.depth) {
      return yield* new LibrarySourceLimitError({ sourcePath, limit: "depth" });
    }
    const rawNames = yield* Effect.tryPromise({
      try: () => NodeFSP.readdir(confinement.lookupBase(directory), { encoding: "buffer" }),
      catch: readError(prefix || "."),
    });
    const names: Array<string> = [];
    for (const rawName of rawNames) {
      const name = decodeName(rawName);
      if (name === null) {
        return yield* fail(prefix ? `${prefix}/${rawName}` : String(rawName), "unsafe-name");
      }
      names.push(name);
    }
    for (const name of names.toSorted(compareCodeUnits)) {
      const entryPath = prefix ? `${prefix}/${name}` : name;
      if (EXCLUDED_NAMES.has(name)) {
        excluded.push(entryPath);
        continue;
      }
      if (!isPortablePathSegment(name) || !isPortablePackagePath(entryPath)) {
        return yield* fail(entryPath, "unsafe-name");
      }
      const collisionKey = entryPath.toLowerCase();
      if (seenKeys.has(collisionKey)) return yield* fail(entryPath, "case-collision");
      seenKeys.add(collisionKey);

      const target = `${confinement.lookupBase(directory)}/${name}`;
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(target),
        catch: readError(entryPath),
      });
      if (stat.isSymbolicLink()) return yield* fail(entryPath, "symlink");
      if (stat.isDirectory()) {
        yield* Effect.acquireUseRelease(
          openChecked(target, DIRECTORY_FLAGS, entryPath),
          (handle) =>
            Effect.gen(function* () {
              const opened = yield* statHandle(handle, entryPath);
              if (!opened.isDirectory() || !sameEntry(opened, stat)) {
                return yield* fail(entryPath, "changed-during-read");
              }
              yield* walk({ handle, path: `${directory.path}/${name}` }, entryPath, depth + 1);
            }),
          close,
        );
        continue;
      }
      if (!stat.isFile()) return yield* fail(entryPath, "special-file");
      if (isSensitiveName(name)) {
        sensitive.push(entryPath);
        continue;
      }
      if (stat.size > SCAN_LIMITS.fileBytes) {
        return yield* new LibrarySourceLimitError({ sourcePath, limit: "file-size" });
      }
      if (files.length >= SCAN_LIMITS.files) {
        return yield* new LibrarySourceLimitError({ sourcePath, limit: "files" });
      }
      const { bytes, executable } = yield* readRegularFile(target, entryPath, stat);
      totalBytes += bytes.byteLength;
      const file: LibraryRevisionFile = {
        path: entryPath,
        size: bytes.byteLength,
        executable,
        sha256: sha256Digest(bytes),
      };
      if (entryPath === LIBRARY_PACKAGE_MANIFEST_FILE) manifestBytes = bytes;
      if (onFile) yield* onFile(file, bytes);
      files.push(file);
    }
  });

  yield* Effect.acquireUseRelease(
    openChecked(root, DIRECTORY_FLAGS, "."),
    (handle) =>
      Effect.gen(function* () {
        const directory: OpenDirectory = { handle, path: root };
        const opened = yield* statHandle(handle, ".");
        if (!opened.isDirectory() || !sameEntry(opened, rootStat)) {
          return yield* fail(".", "changed-during-read");
        }
        // Without /proc, Linux lookups would not be pinned to the held directory.
        const pinned = yield* Effect.tryPromise({
          try: () => NodeFSP.stat(confinement.lookupBase(directory)),
          catch: () =>
            new LibrarySourceInvalidError({ sourcePath, reason: "unsupported-platform" }),
        });
        if (!sameEntry(pinned, opened)) {
          return yield* new LibrarySourceInvalidError({
            sourcePath,
            reason: "unsupported-platform",
          });
        }
        yield* walk(directory, "", 0);
      }),
    close,
  );
  if (sensitive.length > 0) {
    return yield* new LibrarySensitiveFileError({ sourcePath, entryPaths: sensitive });
  }
  return { root, files, excluded, totalBytes, manifestBytes } satisfies ScannedSource;
});
