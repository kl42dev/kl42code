// @effect-diagnostics nodeBuiltinImport:off
// The FileSystem service cannot lstat or open with O_NOFOLLOW/O_NONBLOCK, which this scan needs.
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
  /\.(?:pem|key|p12|pfx)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/,
  /^\.(?:netrc|npmrc|pypirc)$/,
];

const isSensitiveName = (name: string) =>
  SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(name));

// O_NONBLOCK keeps a FIFO swapped in after lstat from hanging the open. Windows lacks both
// flags; the post-open identity check still rejects a swapped entry there.
const OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export interface ScannedSource {
  readonly root: string;
  readonly files: ReadonlyArray<LibraryRevisionFile>;
  readonly excluded: ReadonlyArray<string>;
  readonly totalBytes: number;
  readonly manifestBytes: Uint8Array | null;
}

/**
 * Walks an explicit source directory without following links, executing, or reading files whose
 * names suggest credentials. `onFile` sees exactly the bytes that were hashed.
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
  const recordsExecutableBit = (yield* HostProcess.Platform) !== "win32";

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

  const readRegularFile = (absolutePath: string, entryPath: string, expected: NodeFS.Stats) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(absolutePath, OPEN_FLAGS),
        catch: readError(entryPath),
      }),
      (handle) =>
        Effect.gen(function* () {
          const opened = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: readError(entryPath),
          });
          if (!opened.isFile() || opened.ino !== expected.ino || opened.dev !== expected.dev) {
            return yield* fail(entryPath, "changed-during-read");
          }
          const bytes = yield* Effect.tryPromise({
            try: () => handle.readFile(),
            catch: readError(entryPath),
          });
          if (bytes.length !== opened.size) return yield* fail(entryPath, "changed-during-read");
          return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }),
      (handle) => Effect.promise(() => handle.close()),
    );

  // Untraced: one call per directory, already covered by the scan's span.
  const walk: (
    directory: string,
    prefix: string,
    depth: number,
  ) => Effect.Effect<
    void,
    LibraryUnsafeEntryError | LibrarySourceLimitError | LibrarySourceReadError | LibraryStorageError
  > = Effect.fnUntraced(function* (directory: string, prefix: string, depth: number) {
    if (depth > SCAN_LIMITS.depth) {
      return yield* new LibrarySourceLimitError({ sourcePath, limit: "depth" });
    }
    const names = yield* Effect.tryPromise({
      try: () => NodeFSP.readdir(directory),
      catch: readError(prefix || "."),
    });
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

      const absolutePath = NodePath.join(directory, name);
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(absolutePath),
        catch: readError(entryPath),
      });
      if (stat.isSymbolicLink()) return yield* fail(entryPath, "symlink");
      if (stat.isDirectory()) {
        yield* walk(absolutePath, entryPath, depth + 1);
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
      const bytes = yield* readRegularFile(absolutePath, entryPath, stat);
      totalBytes += bytes.byteLength;
      if (totalBytes > SCAN_LIMITS.totalBytes) {
        return yield* new LibrarySourceLimitError({ sourcePath, limit: "total-size" });
      }
      const file: LibraryRevisionFile = {
        path: entryPath,
        size: bytes.byteLength,
        executable: recordsExecutableBit && (stat.mode & 0o111) !== 0,
        sha256: sha256Digest(bytes),
      };
      if (entryPath === LIBRARY_PACKAGE_MANIFEST_FILE) manifestBytes = bytes;
      if (onFile) yield* onFile(file, bytes);
      files.push(file);
    }
  });

  yield* walk(root, "", 0);
  if (sensitive.length > 0) {
    return yield* new LibrarySensitiveFileError({ sourcePath, entryPaths: sensitive });
  }
  return { root, files, excluded, totalBytes, manifestBytes } satisfies ScannedSource;
});
