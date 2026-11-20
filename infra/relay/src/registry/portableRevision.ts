import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  CONNECT_REGISTRY_LIMITS,
  ConnectRegistryInvalidRevisionError,
  type ConnectRegistryInvalidRevisionReason,
  ConnectRegistryLimitExceededError,
} from "@t3tools/contracts/connectRegistry";
import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageManifest,
  checkLibraryManifestComponents,
  type LibraryManifestComponentProblem,
  type LibraryPackageId,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import {
  checkLibraryPortableFileTable,
  libraryTreeDigestInput,
  type LibraryPortableRevision,
} from "@t3tools/contracts/libraryPortable";

export interface VerifiedRevisionFile {
  readonly file: LibraryRevisionFile;
  readonly content: Uint8Array;
}

export interface VerifiedRevision {
  readonly packageId: LibraryPackageId;
  readonly revisionId: string;
  readonly version: string | null;
  readonly name: string | null;
  readonly totalBytes: number;
  /** Sorted by path, the order pull returns them in. */
  readonly files: ReadonlyArray<VerifiedRevisionFile>;
}

export const sha256Digest = (bytes: Uint8Array): string => `sha256:${bytesToHex(sha256(bytes))}`;

const textEncoder = new TextEncoder();
const decodeManifest = Schema.decodeUnknownOption(LibraryPackageManifest, {
  onExcessProperty: "error",
});

const invalid = (reason: ConnectRegistryInvalidRevisionReason, path?: string) =>
  Result.fail(
    new ConnectRegistryInvalidRevisionError({
      code: "registry_invalid_revision",
      reason,
      ...(path === undefined ? {} : { path }),
    }),
  );

const COMPONENT_REASONS: Record<
  LibraryManifestComponentProblem["reason"],
  ConnectRegistryInvalidRevisionReason
> = {
  "duplicate-component": "manifest_duplicate_component",
  "unknown-dependency": "manifest_unknown_dependency",
  "missing-path": "manifest_component_missing",
  "skill-without-skill-file": "manifest_skill_file_missing",
};

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Checks everything a stored revision must satisfy before any write, so any environment's local
 * library can ingest it: identity, the shared path rules, bytes against their descriptors, the
 * tree digest and the manifest's package identity and component rules.
 * Package content is hashed and the manifest parsed as JSON; nothing else is interpreted.
 */
export function verifyPortableRevision(
  packageId: LibraryPackageId,
  envelope: LibraryPortableRevision,
): Result.Result<
  VerifiedRevision,
  ConnectRegistryInvalidRevisionError | ConnectRegistryLimitExceededError
> {
  if (envelope.packageId !== packageId) return invalid("identity_mismatch");
  const descriptors = envelope.files.map((entry) => entry.file);
  const problem = checkLibraryPortableFileTable(descriptors);
  if (problem !== null) {
    switch (problem.reason) {
      case "duplicate-path":
        return invalid("duplicate_path", problem.path);
      case "path-collision":
        return invalid("path_collision", problem.path);
      case "too-deep":
        return invalid("path_too_deep", problem.path);
      case "credential-name":
        return invalid("credential_name", problem.path);
      case "manifest-missing":
        return invalid("manifest_missing");
      case "too-many-bytes":
        return Result.fail(
          new ConnectRegistryLimitExceededError({
            code: "registry_limit_exceeded",
            limit: "revision_bytes",
            max: CONNECT_REGISTRY_LIMITS.revisionDecodedBytes,
          }),
        );
    }
  }

  const files: Array<VerifiedRevisionFile> = [];
  let totalBytes = 0;
  let manifestBytes: Uint8Array | undefined;
  for (const entry of envelope.files) {
    const decoded = Base64.decode(entry.contentBase64);
    if (Result.isFailure(decoded)) return invalid("invalid_base64", entry.file.path);
    const content = decoded.success;
    if (content.byteLength !== entry.file.size) return invalid("size_mismatch", entry.file.path);
    if (sha256Digest(content) !== entry.file.sha256) {
      return invalid("digest_mismatch", entry.file.path);
    }
    totalBytes += content.byteLength;
    if (entry.file.path === LIBRARY_PACKAGE_MANIFEST_FILE) manifestBytes = content;
    files.push({ file: entry.file, content });
  }
  if (
    sha256Digest(textEncoder.encode(libraryTreeDigestInput(descriptors))) !== envelope.revisionId
  ) {
    return invalid("revision_id_mismatch");
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    return invalid("manifest_invalid", LIBRARY_PACKAGE_MANIFEST_FILE);
  }
  const manifest = decodeManifest(json);
  if (manifest._tag === "None") return invalid("manifest_invalid", LIBRARY_PACKAGE_MANIFEST_FILE);
  if (manifest.value.packageId !== packageId) return invalid("manifest_package_mismatch");
  const componentProblem = checkLibraryManifestComponents(
    manifest.value,
    descriptors.map((file) => file.path),
  );
  if (componentProblem !== null) {
    return invalid(COMPONENT_REASONS[componentProblem.reason], componentProblem.componentPath);
  }

  return Result.succeed({
    packageId,
    revisionId: envelope.revisionId,
    version: manifest.value.version ?? null,
    name: manifest.value.name ?? null,
    totalBytes,
    files: files.toSorted((left, right) => compareCodeUnits(left.file.path, right.file.path)),
  });
}
