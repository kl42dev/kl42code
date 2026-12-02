// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous SHA-256 hashing runs inside both the worker and tests.
import * as NodeCrypto from "node:crypto";

import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  isPortablePackagePath,
  type LibraryContentDigest,
} from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import * as YAML from "yaml";

import { parseFrontmatter } from "../library/libraryProjectionPlan.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import {
  SKILL_MATERIALIZATION_LIMITS,
  digestSkillFileDescriptors,
} from "../library/librarySkillMaterializationPlan.ts";
import type { SkillTreeImage } from "./skillTreeObservation.ts";

const COPY_ORIGIN_VERSION = "1";
export const COPY_UNDO_ARCHIVE_LIMIT_BYTES = 16 * 1024 * 1024;

const FRONTMATTER_PATTERN = /^---(\r?\n)([\s\S]*?)(\r?\n)---(\r?\n|$)/;
const PORTABLE_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const ZERO_DIGEST = "0".repeat(64);
const SPACE_HINT_MAX_BYTES = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

const RESERVED_PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  "t3_package",
  "t3_revision",
  "t3_component",
  "t3_tree_sha256",
  "t3_origin_version",
  "t3_space_hint",
]);

const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface CopyProvenanceFileInput {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

export interface PrepareCopyProvenanceInput {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly spaceHint?: string | undefined;
  readonly files: ReadonlyArray<CopyProvenanceFileInput>;
}

export type CopyProvenanceKind = "frontmatter" | "db-only";

export type PrepareCopyProvenanceFailureReason =
  | "invalid-input"
  | "invalid-frontmatter"
  | "unsupported-layout"
  | "limit";

export type PrepareCopyProvenanceResult =
  | {
      readonly ok: true;
      readonly provenanceKind: CopyProvenanceKind;
      readonly portableDigest: string | null;
      readonly descriptorDigest: LibraryContentDigest;
      readonly skillMdBytes: Uint8Array;
      readonly fileCount: number;
      readonly totalBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: PrepareCopyProvenanceFailureReason;
      readonly detail: string;
    };

export interface VerifiedCopyProvenanceMetadata {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly treeSha256: string;
  readonly originVersion: typeof COPY_ORIGIN_VERSION;
  readonly spaceHint: string | null;
}

export type VerifyCopyProvenanceResult =
  | {
      readonly kind: "verified";
      readonly provenance: VerifiedCopyProvenanceMetadata;
      readonly portableDigest: string;
      readonly authority: "match-candidate-only";
    }
  | {
      readonly kind: "mismatch";
      readonly provenance: VerifiedCopyProvenanceMetadata;
      readonly expectedDigest: string;
      readonly actualDigest: string;
    }
  | {
      readonly kind: "absent";
    }
  | {
      readonly kind: "unverified";
      readonly reason:
        | "missing-skill-md"
        | "invalid-frontmatter"
        | "invalid-metadata"
        | "invalid-tree";
    };

function sha256Hex(bytes: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function compareUtf8Bytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function isValidSpaceHint(value: string): boolean {
  return (
    value.length > 0 &&
    value.trim() === value &&
    !CONTROL_CHAR_PATTERN.test(value) &&
    Buffer.byteLength(value, "utf8") <= SPACE_HINT_MAX_BYTES
  );
}

interface ParsedFrontmatterSlice {
  readonly openEol: "\n" | "\r\n";
  readonly openPrefixBytes: number;
  readonly yamlBody: string;
  readonly trailingAfterClose: string;
  readonly headerByteLength: number;
  readonly bodyBytes: Uint8Array;
  readonly document: YAML.Document.Parsed;
}

function parseFrontmatterSlice(skillMdBytes: Uint8Array): ParsedFrontmatterSlice | null {
  let text: string;
  try {
    text = utf8Decoder.decode(skillMdBytes);
  } catch {
    return null;
  }
  const match = FRONTMATTER_PATTERN.exec(text);
  if (match === null) {
    return null;
  }
  const openEol = match[1] === "\r\n" ? "\r\n" : "\n";
  const yamlBody = match[2] ?? "";
  const trailingAfterClose = match[4] ?? "";
  const openPrefixBytes = Buffer.byteLength(`---${openEol}`, "utf8");
  const headerByteLength = Buffer.byteLength(match[0], "utf8");
  const bodyBytes = skillMdBytes.subarray(headerByteLength);
  const document = YAML.parseDocument(yamlBody, { uniqueKeys: true });
  if (document.errors.length > 0 || !YAML.isMap(document.contents)) {
    return null;
  }
  return {
    openEol,
    openPrefixBytes,
    yamlBody,
    trailingAfterClose,
    headerByteLength,
    bodyBytes,
    document,
  };
}

function hasTopLevelKey(map: YAML.YAMLMap, targetKey: string): boolean {
  for (const item of map.items) {
    if (YAML.isScalar(item.key) && item.key.value === targetKey) {
      return true;
    }
  }
  return false;
}

function findMapPair(map: YAML.YAMLMap, targetKey: string): YAML.Pair | undefined {
  for (const item of map.items) {
    if (YAML.isScalar(item.key) && item.key.value === targetKey) {
      return item;
    }
  }
  return undefined;
}

type FlatMetadataInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "flat"; readonly entries: ReadonlyArray<readonly [string, string]> }
  | { readonly kind: "non-flat" };

function inspectExistingMetadata(rootMap: YAML.YAMLMap): FlatMetadataInspection {
  const pair = findMapPair(rootMap, "metadata");
  if (pair === undefined) {
    return { kind: "absent" };
  }
  const node = pair.value;
  if (!YAML.isMap(node) || node.anchor !== undefined) {
    return { kind: "non-flat" };
  }
  const entries: Array<readonly [string, string]> = [];
  for (const item of node.items) {
    if (
      YAML.isAlias(item.key) ||
      YAML.isAlias(item.value) ||
      !YAML.isScalar(item.key) ||
      !YAML.isScalar(item.value) ||
      item.key.anchor !== undefined ||
      item.value.anchor !== undefined ||
      typeof item.key.value !== "string" ||
      typeof item.value.value !== "string" ||
      item.key.value === "<<"
    ) {
      return { kind: "non-flat" };
    }
    entries.push([item.key.value, item.value.value]);
  }
  return { kind: "flat", entries };
}

interface LocatedDigestSpan {
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly value: string;
}

function locatePortableDigestSpan(
  skillMdBytes: Uint8Array,
  slice: ParsedFrontmatterSlice,
): LocatedDigestSpan | null {
  if (!YAML.isMap(slice.document.contents)) {
    return null;
  }
  const metadataPair = findMapPair(slice.document.contents, "metadata");
  if (metadataPair === undefined || !YAML.isMap(metadataPair.value)) {
    return null;
  }
  const digestPair = findMapPair(metadataPair.value, "t3_tree_sha256");
  if (
    digestPair === undefined ||
    !YAML.isScalar(digestPair.value) ||
    typeof digestPair.value.value !== "string" ||
    !PORTABLE_DIGEST_PATTERN.test(digestPair.value.value) ||
    digestPair.value.range === undefined ||
    digestPair.value.range === null
  ) {
    return null;
  }

  const value = digestPair.value.value;
  const [rangeStart, valueEnd] = digestPair.value.range;
  const rawToken = slice.yamlBody.slice(rangeStart, valueEnd);
  let hexCharStart: number;
  if (
    rawToken.length === 66 &&
    ((rawToken[0] === '"' && rawToken[65] === '"') ||
      (rawToken[0] === "'" && rawToken[65] === "'")) &&
    rawToken.slice(1, 65) === value
  ) {
    hexCharStart = rangeStart + 1;
  } else if (rawToken.length === 64 && rawToken === value) {
    hexCharStart = rangeStart;
  } else {
    return null;
  }

  const byteStart =
    slice.openPrefixBytes + Buffer.byteLength(slice.yamlBody.slice(0, hexCharStart), "utf8");
  const byteEnd = byteStart + 64;
  if (byteEnd > slice.headerByteLength || byteEnd > skillMdBytes.byteLength) {
    return null;
  }
  if (Buffer.from(skillMdBytes.subarray(byteStart, byteEnd)).toString("ascii") !== value) {
    return null;
  }
  return { byteStart, byteEnd, value };
}

function computePortableTreeDigest(
  files: ReadonlyArray<CopyProvenanceFileInput>,
  zeroedSkillMdBytes: Uint8Array,
): string {
  const tuples = files
    .map((file) => {
      const effectiveBytes = file.path === "SKILL.md" ? zeroedSkillMdBytes : file.bytes;
      return [
        file.path,
        sha256Hex(effectiveBytes),
        effectiveBytes.byteLength,
        file.executable,
      ] as const;
    })
    .toSorted((left, right) => compareUtf8Bytes(left[0], right[0]));
  return sha256Hex(JSON.stringify(tuples));
}

function buildCanonicalMetadataMap(
  document: YAML.Document.Parsed,
  userEntries: ReadonlyArray<readonly [string, string]>,
  provenance: {
    readonly packageId: LibraryPackageId;
    readonly revisionId: LibraryRevisionId;
    readonly componentId: LibraryComponentId;
    readonly spaceHint: string | undefined;
  },
): YAML.YAMLMap {
  const map = new YAML.YAMLMap();
  map.flow = false;
  const addQuotedPair = (key: string, value: string) => {
    const keyNode = document.createNode(key);
    const valueNode = new YAML.Scalar(value);
    valueNode.type = YAML.Scalar.QUOTE_DOUBLE;
    map.items.push(new YAML.Pair(keyNode, valueNode));
  };
  for (const [key, value] of userEntries) {
    if (!RESERVED_PROVENANCE_KEYS.has(key)) {
      addQuotedPair(key, value);
    }
  }
  addQuotedPair("t3_package", provenance.packageId);
  addQuotedPair("t3_revision", provenance.revisionId);
  addQuotedPair("t3_component", provenance.componentId);
  addQuotedPair("t3_tree_sha256", ZERO_DIGEST);
  addQuotedPair("t3_origin_version", COPY_ORIGIN_VERSION);
  if (provenance.spaceHint !== undefined) {
    addQuotedPair("t3_space_hint", provenance.spaceHint);
  }
  return map;
}

function validateCopyFileList(files: ReadonlyArray<CopyProvenanceFileInput>):
  | { readonly ok: true; readonly skillMdIndex: number; readonly totalBytes: number }
  | {
      readonly ok: false;
      readonly reason: PrepareCopyProvenanceFailureReason;
      readonly detail: string;
    } {
  if (files.length === 0 || files.length > SKILL_MATERIALIZATION_LIMITS.maxFiles) {
    return { ok: false, reason: "limit", detail: "Copy file count exceeds supported bounds." };
  }
  const seen = new Set<string>();
  let skillMdIndex = -1;
  let totalBytes = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!;
    if (!isPortablePackagePath(file.path)) {
      return { ok: false, reason: "invalid-input", detail: `Unsafe relative path '${file.path}'.` };
    }
    if (seen.has(file.path)) {
      return {
        ok: false,
        reason: "invalid-input",
        detail: `Duplicate relative path '${file.path}'.`,
      };
    }
    seen.add(file.path);
    const size = file.bytes.byteLength;
    if (size > SKILL_MATERIALIZATION_LIMITS.maxFileBytes) {
      return { ok: false, reason: "limit", detail: `File '${file.path}' exceeds 8 MiB limit.` };
    }
    totalBytes += size;
    if (totalBytes > SKILL_MATERIALIZATION_LIMITS.maxTotalBytes) {
      return { ok: false, reason: "limit", detail: "Total Copy payload exceeds 32 MiB limit." };
    }
    if (file.path === "SKILL.md") {
      skillMdIndex = index;
    }
  }
  if (skillMdIndex < 0) {
    return {
      ok: false,
      reason: "unsupported-layout",
      detail: "Skill package is missing root SKILL.md.",
    };
  }
  return { ok: true, skillMdIndex, totalBytes };
}

function computeDescriptorDigest(
  files: ReadonlyArray<CopyProvenanceFileInput>,
  skillMdBytes: Uint8Array,
): LibraryContentDigest {
  return digestSkillFileDescriptors(
    files.map((file) => {
      const effectiveBytes = file.path === "SKILL.md" ? skillMdBytes : file.bytes;
      return [
        file.path,
        sha256Digest(effectiveBytes),
        effectiveBytes.byteLength,
        file.executable,
      ] as const;
    }),
  );
}

/**
 * Pure Copy frontmatter provenance injector and digest assembler.
 * Intended to run inside the Skills mutation worker so large Copy trees never hash on the main loop.
 */
export function prepareCopyProvenance(
  input: PrepareCopyProvenanceInput,
): PrepareCopyProvenanceResult {
  if (
    !isPackageId(input.packageId) ||
    !isRevisionId(input.revisionId) ||
    !isComponentId(input.componentId) ||
    (input.spaceHint !== undefined && !isValidSpaceHint(input.spaceHint))
  ) {
    return {
      ok: false,
      reason: "invalid-input",
      detail: "Invalid Copy provenance identity input.",
    };
  }

  const fileCheck = validateCopyFileList(input.files);
  if (!fileCheck.ok) {
    return fileCheck;
  }

  const originalSkillMd = input.files[fileCheck.skillMdIndex]!;
  const slice = parseFrontmatterSlice(originalSkillMd.bytes);
  if (slice === null || !YAML.isMap(slice.document.contents)) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "SKILL.md frontmatter is absent, malformed, or contains duplicate keys.",
    };
  }
  if (hasTopLevelKey(slice.document.contents, "hooks")) {
    return {
      ok: false,
      reason: "unsupported-layout",
      detail: "SKILL.md declares hooks frontmatter, which is unsupported.",
    };
  }

  const metadataState = inspectExistingMetadata(slice.document.contents);
  if (metadataState.kind === "non-flat") {
    const unchangedBytes = Uint8Array.from(originalSkillMd.bytes);
    return {
      ok: true,
      provenanceKind: "db-only",
      portableDigest: null,
      descriptorDigest: computeDescriptorDigest(input.files, unchangedBytes),
      skillMdBytes: unchangedBytes,
      fileCount: input.files.length,
      totalBytes: fileCheck.totalBytes,
    };
  }

  const metadataMap = buildCanonicalMetadataMap(
    slice.document,
    metadataState.kind === "flat" ? metadataState.entries : [],
    {
      packageId: input.packageId,
      revisionId: input.revisionId,
      componentId: input.componentId,
      spaceHint: input.spaceHint,
    },
  );
  slice.document.set("metadata", metadataMap);

  const renderedYamlRaw = slice.document.toString({ lineWidth: 0 });
  const trimmedYaml = renderedYamlRaw.endsWith("\n")
    ? renderedYamlRaw.slice(0, -1)
    : renderedYamlRaw;
  const normalizedYaml = trimmedYaml.replaceAll("\r\n", "\n").replaceAll("\n", slice.openEol);
  const placeholderHeader = Buffer.from(
    `---${slice.openEol}${normalizedYaml}${slice.openEol}---${slice.trailingAfterClose}`,
    "utf8",
  );
  const placeholderSkillMdBytes = Buffer.concat([placeholderHeader, slice.bodyBytes]);

  const placeholderSlice = parseFrontmatterSlice(placeholderSkillMdBytes);
  if (placeholderSlice === null) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "Rendered SKILL.md frontmatter could not be reparsed.",
    };
  }
  const span = locatePortableDigestSpan(placeholderSkillMdBytes, placeholderSlice);
  if (span === null || span.value !== ZERO_DIGEST) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "Could not locate exact t3_tree_sha256 scalar byte range.",
    };
  }

  const portableDigest = computePortableTreeDigest(input.files, placeholderSkillMdBytes);
  const finalSkillMdBytes = Buffer.from(placeholderSkillMdBytes);
  finalSkillMdBytes.write(portableDigest, span.byteStart, 64, "ascii");

  const finalSize = finalSkillMdBytes.byteLength;
  const finalTotalBytes = fileCheck.totalBytes - originalSkillMd.bytes.byteLength + finalSize;
  if (
    finalSize > SKILL_MATERIALIZATION_LIMITS.maxFileBytes ||
    finalTotalBytes > SKILL_MATERIALIZATION_LIMITS.maxTotalBytes
  ) {
    return {
      ok: false,
      reason: "limit",
      detail: "SKILL.md with Copy provenance exceeds supported file or total byte limits.",
    };
  }

  const finalSlice = parseFrontmatterSlice(finalSkillMdBytes);
  if (
    finalSlice === null ||
    Buffer.compare(finalSlice.bodyBytes, slice.bodyBytes) !== 0 ||
    !parseFrontmatter(utf8Decoder.decode(finalSkillMdBytes)).ok
  ) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "Post-injection SKILL.md verification failed.",
    };
  }

  const finalFiles = input.files.map((file, index) =>
    index === fileCheck.skillMdIndex ? { ...file, bytes: finalSkillMdBytes } : file,
  );
  const verification = verifyCopyProvenance(finalFiles);
  if (verification.kind !== "verified" || verification.portableDigest !== portableDigest) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "Post-injection Copy provenance round-trip verification failed.",
    };
  }

  return {
    ok: true,
    provenanceKind: "frontmatter",
    portableDigest,
    descriptorDigest: computeDescriptorDigest(input.files, finalSkillMdBytes),
    skillMdBytes: finalSkillMdBytes,
    fileCount: input.files.length,
    totalBytes: finalTotalBytes,
  };
}

/**
 * Verifies embedded C-11 portable Copy provenance against exact file bytes and executable modes.
 * Valid provenance yields a match candidate only and never establishes placement ownership.
 */
export function verifyCopyProvenance(
  files: ReadonlyArray<CopyProvenanceFileInput>,
): VerifyCopyProvenanceResult {
  const seen = new Set<string>();
  let skillMd: CopyProvenanceFileInput | null = null;
  for (const file of files) {
    if (!isPortablePackagePath(file.path) || seen.has(file.path)) {
      return { kind: "unverified", reason: "invalid-tree" };
    }
    seen.add(file.path);
    if (file.path === "SKILL.md") {
      skillMd = file;
    }
  }
  if (skillMd === null) {
    return { kind: "unverified", reason: "missing-skill-md" };
  }

  const slice = parseFrontmatterSlice(skillMd.bytes);
  if (slice === null || !YAML.isMap(slice.document.contents)) {
    return { kind: "unverified", reason: "invalid-frontmatter" };
  }
  const metadata = inspectExistingMetadata(slice.document.contents);
  if (metadata.kind === "absent") {
    return { kind: "absent" };
  }
  if (metadata.kind === "non-flat") {
    return { kind: "unverified", reason: "invalid-metadata" };
  }

  const values = new Map(metadata.entries);
  const hasAnyReserved = [...RESERVED_PROVENANCE_KEYS].some((key) => values.has(key));
  if (!hasAnyReserved) {
    return { kind: "absent" };
  }

  const rawPackageId = values.get("t3_package");
  const rawRevisionId = values.get("t3_revision");
  const rawComponentId = values.get("t3_component");
  const rawTreeSha256 = values.get("t3_tree_sha256");
  const rawOriginVersion = values.get("t3_origin_version");
  const rawSpaceHint = values.get("t3_space_hint");

  if (
    rawPackageId === undefined ||
    rawRevisionId === undefined ||
    rawComponentId === undefined ||
    rawTreeSha256 === undefined ||
    rawOriginVersion !== COPY_ORIGIN_VERSION ||
    !isPackageId(rawPackageId) ||
    !isRevisionId(rawRevisionId) ||
    !isComponentId(rawComponentId) ||
    !PORTABLE_DIGEST_PATTERN.test(rawTreeSha256) ||
    (rawSpaceHint !== undefined && !isValidSpaceHint(rawSpaceHint))
  ) {
    return { kind: "unverified", reason: "invalid-metadata" };
  }

  const span = locatePortableDigestSpan(skillMd.bytes, slice);
  if (span === null || span.value !== rawTreeSha256) {
    return { kind: "unverified", reason: "invalid-metadata" };
  }

  const zeroedSkillMdBytes = Buffer.from(skillMd.bytes);
  zeroedSkillMdBytes.fill(0x30, span.byteStart, span.byteEnd);
  const actualDigest = computePortableTreeDigest(files, zeroedSkillMdBytes);
  const provenance: VerifiedCopyProvenanceMetadata = {
    packageId: rawPackageId,
    revisionId: rawRevisionId,
    componentId: rawComponentId,
    treeSha256: rawTreeSha256,
    originVersion: COPY_ORIGIN_VERSION,
    spaceHint: rawSpaceHint ?? null,
  };

  if (actualDigest !== rawTreeSha256) {
    return {
      kind: "mismatch",
      provenance,
      expectedDigest: rawTreeSha256,
      actualDigest,
    };
  }
  return {
    kind: "verified",
    provenance,
    portableDigest: actualDigest,
    authority: "match-candidate-only",
  };
}

/**
 * Local raw Copy fingerprint over observed file bytes, entry types, and mode bits (excluding dev/ino).
 */
export function computeRawCopyFingerprint(image: SkillTreeImage): LibraryContentDigest {
  const entries = image.entries
    .map((entry) =>
      entry.kind === "directory"
        ? ([entry.path, "directory", entry.mode & 0o7777] as const)
        : ([entry.path, "file", entry.mode & 0o7777, Number(entry.size), entry.sha256] as const),
    )
    .toSorted((left, right) => compareUtf8Bytes(left[0], right[0]));
  return sha256Digest(JSON.stringify(["t3-skill-copy-raw:v1", entries]));
}

export interface CopyUndoArchiveEstimate {
  readonly estimatedBytes: number;
  readonly limitBytes: number;
  readonly undoAvailable: boolean;
}

/**
 * Conservative archive size estimate used by Copy install preview to surface undo-unavailable
 * when a 16-32 MiB Copy fits native publication bounds but exceeds the 16 MiB journal inverse bound.
 */
export function estimateCopyUndoArchiveBytes(
  files: ReadonlyArray<{ readonly path: string; readonly size: number }>,
): CopyUndoArchiveEstimate {
  const directories = new Set<string>([""]);
  let estimatedBytes = 64;
  for (const file of files) {
    const segments = file.path.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      directories.add(segments.slice(0, depth).join("/"));
    }
    estimatedBytes += 96 + Buffer.byteLength(file.path, "utf8") + file.size;
  }
  for (const directory of directories) {
    estimatedBytes += 64 + Buffer.byteLength(directory, "utf8");
  }
  return {
    estimatedBytes,
    limitBytes: COPY_UNDO_ARCHIVE_LIMIT_BYTES,
    undoAvailable: estimatedBytes <= COPY_UNDO_ARCHIVE_LIMIT_BYTES,
  };
}
