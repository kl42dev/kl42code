import * as Schema from "effect/Schema";

import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  checkLibraryFileNamespace,
  isLibrarySensitiveFileName,
} from "./library.ts";

// The portable envelope carries a revision's exact file descriptors and bytes between
// environments and to the Connect registry. Receivers recompute the tree digest and verify every
// byte before storing anything; the envelope never carries local paths or credentials.

export const LIBRARY_PORTABLE_SCHEMA_VERSION = 1;
/** First-transport bound on decoded bytes; the local library itself accepts larger revisions. */
export const LIBRARY_PORTABLE_MAX_DECODED_BYTES = 8 * 1024 * 1024;
export const LIBRARY_PORTABLE_MAX_FILES = 2048;
const LIBRARY_TREE_DIGEST_VERSION = "t3-library-tree/v1";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Standard alphabet, padded, with zero unused bits, so each byte string has one encoding.
 * A single linear pass: a regex over an 11 MB string overflows the stack in V8.
 */
export function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const dataLength = value.length - padding;
  for (let index = 0; index < dataLength; index++) {
    if (BASE64_ALPHABET.indexOf(value.charAt(index)) === -1) return false;
  }
  if (padding === 0) return true;
  const last = BASE64_ALPHABET.indexOf(value.charAt(dataLength - 1));
  return padding === 2 ? (last & 0b1111) === 0 : (last & 0b11) === 0;
}

const MAX_BASE64_LENGTH = Math.ceil(LIBRARY_PORTABLE_MAX_DECODED_BYTES / 3) * 4;

export const LibraryPortableFile = Schema.Struct({
  file: LibraryRevisionFile,
  contentBase64: Schema.String.check(
    Schema.isMaxLength(MAX_BASE64_LENGTH),
    Schema.makeFilter(isCanonicalBase64, { expected: "canonical padded standard base64" }),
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
  | {
      readonly reason: "duplicate-path" | "path-collision" | "too-deep" | "credential-name";
      readonly path: string;
    }
  | { readonly reason: "manifest-missing" }
  | { readonly reason: "too-many-bytes" };

// Entries the scan skips plus well-known credential stores. Transports refuse them even where the
// local scan keeps one, so a revision holding them stays on its own environment.
const PORTABLE_FORBIDDEN_NAMES = new Set([
  ".git",
  ".ds_store",
  ".ssh",
  ".aws",
  ".gnupg",
  ".git-credentials",
  "auth.json",
  "credentials",
  "credentials.json",
  "tokens.json",
  "oauth.json",
]);

export const isForbiddenPortableName = (name: string) =>
  isLibrarySensitiveFileName(name) || PORTABLE_FORBIDDEN_NAMES.has(name.toLowerCase());

/**
 * Structural checks a receiver runs before decoding bytes: the local library's namespace and
 * depth rules, no path segment named like a credential, the manifest present and the declared
 * sizes within the transport bound.
 */
export function checkLibraryPortableFileTable(
  files: ReadonlyArray<LibraryRevisionFile>,
): LibraryPortableTableProblem | null {
  const namespace = checkLibraryFileNamespace(files);
  if (namespace !== null) return namespace;
  let totalBytes = 0;
  let manifest = false;
  for (const file of files) {
    if (file.path.split("/").some(isForbiddenPortableName)) {
      return { reason: "credential-name", path: file.path };
    }
    if (file.path === LIBRARY_PACKAGE_MANIFEST_FILE) manifest = true;
    totalBytes += file.size;
  }
  if (!manifest) return { reason: "manifest-missing" };
  if (totalBytes > LIBRARY_PORTABLE_MAX_DECODED_BYTES) return { reason: "too-many-bytes" };
  return null;
}
