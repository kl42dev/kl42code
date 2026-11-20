import * as Schema from "effect/Schema";

import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "./library.ts";

// The portable envelope carries a revision's exact file descriptors and bytes between
// environments and to the Connect registry. Receivers recompute the tree digest and verify every
// byte before storing anything; the envelope never carries local paths or credentials.

const LIBRARY_PORTABLE_SCHEMA_VERSION = 1;
/** First-transport bound on decoded bytes; the local library itself accepts larger revisions. */
export const LIBRARY_PORTABLE_MAX_DECODED_BYTES = 8 * 1024 * 1024;
const LIBRARY_PORTABLE_MAX_FILES = 2048;
const LIBRARY_TREE_DIGEST_VERSION = "t3-library-tree/v1";

// Standard alphabet with padding: one encoding per byte string.
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const LibraryPortableFile = Schema.Struct({
  file: LibraryRevisionFile,
  contentBase64: Schema.String.check(
    Schema.isMaxLength(Math.ceil(LIBRARY_PORTABLE_MAX_DECODED_BYTES / 3) * 4),
    Schema.isPattern(CANONICAL_BASE64),
  ),
});
export type LibraryPortableFile = typeof LibraryPortableFile.Type;

/** One package revision with its bytes. The manifest travels as the `t3-package.json` file. */
export const LibraryPortableRevision = Schema.Struct({
  schemaVersion: Schema.Literal(LIBRARY_PORTABLE_SCHEMA_VERSION),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  files: Schema.Array(LibraryPortableFile).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LIBRARY_PORTABLE_MAX_FILES),
  ),
});
export type LibraryPortableRevision = typeof LibraryPortableRevision.Type;

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * The exact string the local library hashes (SHA-256, `sha256:<hex>`) into a revision ID. Hashing
 * stays with the caller so this module needs no crypto runtime.
 */
export function libraryTreeDigestInput(files: ReadonlyArray<LibraryRevisionFile>): string {
  return JSON.stringify([
    LIBRARY_TREE_DIGEST_VERSION,
    [...files]
      .sort((left, right) => compareCodeUnits(left.path, right.path))
      .map((file) => [file.path, file.size, file.executable, file.sha256]),
  ]);
}

export type LibraryPortableTableProblem =
  | { readonly reason: "duplicate-path" | "path-collision"; readonly path: string }
  | { readonly reason: "manifest-missing" }
  | { readonly reason: "too-many-bytes" };

/**
 * Structural checks a receiver runs before decoding bytes: no path repeats or folds onto another
 * on a case-insensitive volume, no file names another file's directory, the manifest is present
 * and the declared sizes fit the transport bound.
 */
export function checkLibraryPortableFileTable(
  files: ReadonlyArray<LibraryRevisionFile>,
): LibraryPortableTableProblem | null {
  const exact = new Set<string>();
  const folded = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    if (exact.has(file.path)) return { reason: "duplicate-path", path: file.path };
    exact.add(file.path);
    const key = file.path.toLowerCase();
    if (folded.has(key)) return { reason: "path-collision", path: file.path };
    folded.add(key);
    totalBytes += file.size;
  }
  for (const file of files) {
    const key = file.path.toLowerCase();
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      if (folded.has(key.slice(0, slash))) return { reason: "path-collision", path: file.path };
    }
  }
  if (!exact.has(LIBRARY_PACKAGE_MANIFEST_FILE)) return { reason: "manifest-missing" };
  if (totalBytes > LIBRARY_PORTABLE_MAX_DECODED_BYTES) return { reason: "too-many-bytes" };
  return null;
}
