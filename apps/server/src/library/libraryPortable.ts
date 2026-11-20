import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  type LibraryPackageId,
  type LibraryRevisionId,
  LibraryRevisionFile,
} from "@t3tools/contracts/library";
import {
  LibraryPortableRevision,
  LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  checkLibraryPortableFileTable,
} from "@t3tools/contracts/libraryPortable";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { buildRevision, computeRevisionId, sha256Digest } from "./libraryRevision.ts";
import { isScannableFileTable, isSensitiveName } from "./librarySourceScan.ts";

export class LibraryPortableInvalidError extends Schema.TaggedError<LibraryPortableInvalidError>()(
  "LibraryPortableInvalidError",
  {
    reason: Schema.Literals([
      "schema",
      "identity",
      "table",
      "credential-name",
      "base64",
      "size",
      "digest",
      "manifest",
      "limit",
    ]),
  },
) {
  override get message() {
    return "Portable revision rejected. Review its identity, contents and limits.";
  }
}

const CREDENTIAL_NAMES = new Set([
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

/** A path segment no portable revision may contain: credential-like names and VCS/OS metadata. */
export const isUnportableSegment = (name: string) =>
  isSensitiveName(name) ||
  CREDENTIAL_NAMES.has(name.toLowerCase()) ||
  name.toLowerCase() === ".git" ||
  name.toLowerCase() === ".ds_store";

const decode = Schema.decodeEffect(LibraryPortableRevision, { onExcessProperty: "error" });

export const checkPortableFiles = Effect.fn("PackageLibrary.checkPortableFiles")(function* (
  files: ReadonlyArray<LibraryRevisionFile>,
) {
  yield* Schema.decodeEffect(
    Schema.Array(LibraryRevisionFile).check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  )(files).pipe(Effect.mapError(() => new LibraryPortableInvalidError({ reason: "table" })));
  if (files.reduce((sum, file) => sum + file.size, 0) > LIBRARY_PORTABLE_MAX_DECODED_BYTES)
    return yield* new LibraryPortableInvalidError({ reason: "limit" });
  if (checkLibraryPortableFileTable(files) !== null || !isScannableFileTable(files))
    return yield* new LibraryPortableInvalidError({ reason: "table" });
  for (const file of files) {
    if (file.path.split("/").some(isUnportableSegment))
      return yield* new LibraryPortableInvalidError({ reason: "credential-name" });
  }
});

export const verifyPortableRevision = Effect.fn("PackageLibrary.verifyPortableRevision")(
  function* (input: {
    readonly packageId: LibraryPackageId;
    readonly revisionId: LibraryRevisionId;
    readonly revision: LibraryPortableRevision;
  }) {
    const { packageId, revisionId } = input;
    const decoded = yield* decode(input.revision).pipe(
      Effect.mapError(() => new LibraryPortableInvalidError({ reason: "schema" })),
    );
    const revision = {
      ...decoded,
      files: decoded.files.map((entry) => ({
        file: { ...entry.file },
        contentBase64: entry.contentBase64,
      })),
    };
    if (revision.packageId !== packageId || revision.revisionId !== revisionId)
      return yield* new LibraryPortableInvalidError({ reason: "identity" });
    const files = revision.files.map((entry) => entry.file);
    yield* checkPortableFiles(files);
    if (computeRevisionId(files) !== revisionId)
      return yield* new LibraryPortableInvalidError({ reason: "identity" });
    // Check every encoded size before allocating even the first decoded buffer.
    for (const { file, contentBase64 } of revision.files) {
      if (contentBase64.length !== 4 * Math.ceil(file.size / 3))
        return yield* new LibraryPortableInvalidError({ reason: "size" });
    }
    let manifestBytes: Uint8Array | null = null;
    for (const { file, contentBase64 } of revision.files) {
      const bytes = Buffer.from(contentBase64, "base64");
      if (bytes.toString("base64") !== contentBase64)
        return yield* new LibraryPortableInvalidError({ reason: "base64" });
      if (bytes.byteLength !== file.size)
        return yield* new LibraryPortableInvalidError({ reason: "size" });
      if (sha256Digest(bytes) !== file.sha256)
        return yield* new LibraryPortableInvalidError({ reason: "digest" });
      if (file.path === LIBRARY_PACKAGE_MANIFEST_FILE) manifestBytes = bytes;
    }
    const built = buildRevision({ files, manifestBytes });
    if (!built.ok || built.revision.packageId !== packageId)
      return yield* new LibraryPortableInvalidError({ reason: "manifest" });
    return { revision: built.revision, envelope: revision };
  },
);
