import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageManifest,
  checkLibraryManifestComponents,
  type LibraryPackageId,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const decodeManifest = Schema.decodeUnknownOption(LibraryPackageManifest, {
  onExcessProperty: "error",
});
const manifestKeyLimit = Object.keys(LibraryPackageManifest.fields).length;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function readVerifiedLibrarySkillManifest(input: {
  readonly packageId: LibraryPackageId;
  readonly descriptor: LibraryRevisionFile | undefined;
  readonly bytes: Uint8Array | undefined;
  readonly paths: readonly string[];
}): Result.Result<LibraryPackageManifest, "manifest-missing" | "manifest-invalid"> {
  const { packageId, descriptor, bytes, paths } = input;
  if (descriptor === undefined) return Result.fail("manifest-missing");
  if (descriptor.path !== LIBRARY_PACKAGE_MANIFEST_FILE) return Result.fail("manifest-invalid");
  if (bytes === undefined) return Result.fail("manifest-missing");
  if (
    bytes.byteLength !== descriptor.size ||
    `sha256:${bytesToHex(sha256(bytes))}` !== descriptor.sha256
  ) {
    return Result.fail("manifest-invalid");
  }

  let json: unknown;
  try {
    json = JSON.parse(utf8.decode(bytes));
  } catch {
    return Result.fail("manifest-invalid");
  }
  if (
    typeof json !== "object" ||
    json === null ||
    !("components" in json) ||
    !Array.isArray(json.components) ||
    json.components.length < 1 ||
    json.components.length > 1024 ||
    Object.keys(json).length > manifestKeyLimit
  ) {
    return Result.fail("manifest-invalid");
  }
  const manifest = decodeManifest(json);
  if (
    manifest._tag === "None" ||
    manifest.value.packageId !== packageId ||
    checkLibraryManifestComponents(manifest.value, paths) !== null
  ) {
    return Result.fail("manifest-invalid");
  }
  return Result.succeed(manifest.value);
}

export function librarySkillDescriptionExcerpt(
  description: string | undefined,
): string | undefined {
  const excerpt = description
    ?.trim()
    .slice(0, 256)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
  return excerpt || undefined;
}

export function isLibrarySummaryIsoDateTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    Option.exists(DateTime.make(value), (date) => DateTime.formatIso(date) === value)
  );
}
