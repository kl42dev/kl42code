import type { LibraryContentDigest } from "@t3tools/contracts/library";

import { sha256Digest } from "../library/libraryRevision.ts";
import {
  createSkillTreeSiblingNameValidator,
  SKILL_MATERIALIZATION_LIMITS,
} from "../library/librarySkillMaterializationPlan.ts";

export const SKILL_TREE_ARCHIVE_VERSION = 1 as const;
export const SKILL_TREE_ARCHIVE_MAGIC = "T3SKARC\0" as const;
export const SKILL_TREE_ARCHIVE_HEADER_BYTES = 20 as const;
export const SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES = 10 as const;
export const SKILL_TREE_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;
export const SKILL_TREE_ARCHIVE_MAX_FILES = SKILL_MATERIALIZATION_LIMITS.maxFiles;
export const SKILL_TREE_ARCHIVE_MAX_DEPTH = SKILL_MATERIALIZATION_LIMITS.maxDepth;
export const SKILL_TREE_ARCHIVE_MAX_ENTRIES =
  SKILL_MATERIALIZATION_LIMITS.maxFiles * (SKILL_MATERIALIZATION_LIMITS.maxDepth + 1) + 1;
export const SKILL_TREE_ARCHIVE_MAX_FILE_BYTES = SKILL_MATERIALIZATION_LIMITS.maxFileBytes;
export const SKILL_TREE_ARCHIVE_MAX_PATH_BYTES = 4_096;
export const SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES = 255;

export const SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY = 1 as const;
export const SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE = 2 as const;

export type SkillTreeArchiveEntryKind = "directory" | "file";

export type SkillTreeArchiveDirectoryEntry = {
  readonly kind: "directory";
  readonly path: string;
  readonly mode: number;
};

export type SkillTreeArchiveFileEntry = {
  readonly kind: "file";
  readonly path: string;
  readonly mode: number;
  readonly bytes: Uint8Array;
};

export type SkillTreeArchiveEntry = SkillTreeArchiveDirectoryEntry | SkillTreeArchiveFileEntry;

export type SkillTreeArchiveErrorReason =
  | "truncated"
  | "trailing-bytes"
  | "invalid-magic"
  | "unsupported-version"
  | "unsupported-flags"
  | "too-large"
  | "invalid-entry-count"
  | "invalid-entry-kind"
  | "invalid-record-reserved"
  | "invalid-mode"
  | "invalid-root"
  | "invalid-directory-payload"
  | "invalid-path"
  | "duplicate-path"
  | "folded-sibling-collision"
  | "unsorted-entries"
  | "missing-parent"
  | "limit-exceeded";

export type EncodedSkillTreeArchive = {
  readonly version: typeof SKILL_TREE_ARCHIVE_VERSION;
  readonly bytes: Uint8Array;
  readonly sha256: LibraryContentDigest;
  readonly byteLength: number;
  readonly entryCount: number;
  readonly fileCount: number;
  readonly directoryCount: number;
};

export type DecodedSkillTreeArchive = {
  readonly version: typeof SKILL_TREE_ARCHIVE_VERSION;
  readonly byteLength: number;
  readonly entryCount: number;
  readonly fileCount: number;
  readonly directoryCount: number;
  readonly entries: ReadonlyArray<SkillTreeArchiveEntry>;
};

export type SkillTreeArchiveEncodeResult =
  | { readonly ok: true; readonly archive: EncodedSkillTreeArchive }
  | { readonly ok: false; readonly reason: SkillTreeArchiveErrorReason; readonly detail: string };

export type SkillTreeArchiveDecodeResult =
  | { readonly ok: true; readonly archive: DecodedSkillTreeArchive }
  | { readonly ok: false; readonly reason: SkillTreeArchiveErrorReason; readonly detail: string };

export type SkillTreeArchivePathValidation =
  | {
      readonly ok: true;
      readonly pathByteLength: number;
      readonly parentPath: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid-path" | "limit-exceeded";
      readonly limitKind?: "path-length" | "segment-length" | "depth";
      readonly detail: string;
    };

const MAGIC_BYTES = Buffer.from(SKILL_TREE_ARCHIVE_MAGIC, "ascii");
const EMPTY_BUFFER = Buffer.alloc(0);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(
  reason: SkillTreeArchiveErrorReason,
  detail: string,
): { readonly ok: false; readonly reason: SkillTreeArchiveErrorReason; readonly detail: string } {
  return { ok: false, reason, detail };
}

export function maskSkillTreeArchiveMode(mode: number): number {
  return mode & 0o777;
}

export function isPermittedSkillTreeArchiveMode(
  kind: SkillTreeArchiveEntryKind,
  mode: number,
): boolean {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    return false;
  }
  return kind === "directory" ? (mode & 0o500) === 0o500 : (mode & 0o400) === 0o400;
}

export function skillTreeArchiveRecordByteLength(
  pathByteLength: number,
  payloadByteLength: number,
): number {
  return SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES + pathByteLength + payloadByteLength;
}

export function validateSkillTreeArchivePath(
  path: string,
  kind: SkillTreeArchiveEntryKind,
): SkillTreeArchivePathValidation {
  if (path === "") {
    if (kind === "directory") {
      return { ok: true, pathByteLength: 0, parentPath: null };
    }
    return { ok: false, reason: "invalid-path", detail: "File entry cannot have an empty path." };
  }
  if (!path.isWellFormed() || path.includes("\0")) {
    return { ok: false, reason: "invalid-path", detail: "Path contains invalid Unicode or NUL." };
  }
  if (path.startsWith("/") || path.endsWith("/")) {
    return {
      ok: false,
      reason: "invalid-path",
      detail: "Path must not start or end with a slash.",
    };
  }
  const pathByteLength = Buffer.byteLength(path, "utf8");
  if (pathByteLength > SKILL_TREE_ARCHIVE_MAX_PATH_BYTES) {
    return {
      ok: false,
      reason: "limit-exceeded",
      limitKind: "path-length",
      detail: `Path exceeds ${SKILL_TREE_ARCHIVE_MAX_PATH_BYTES} UTF-8 bytes.`,
    };
  }
  const segments = path.split("/");
  const depth = kind === "directory" ? segments.length : segments.length - 1;
  if (depth > SKILL_TREE_ARCHIVE_MAX_DEPTH) {
    return {
      ok: false,
      reason: "limit-exceeded",
      limitKind: "depth",
      detail: `Path depth ${depth} exceeds ${SKILL_TREE_ARCHIVE_MAX_DEPTH}.`,
    };
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return {
        ok: false,
        reason: "invalid-path",
        detail: `Path contains disallowed segment '${segment}'.`,
      };
    }
    if (segment.toLowerCase() === ".git") {
      return {
        ok: false,
        reason: "invalid-path",
        detail: "Path contains disallowed .git segment.",
      };
    }
    if (Buffer.byteLength(segment, "utf8") > SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES) {
      return {
        ok: false,
        reason: "invalid-path",
        limitKind: "segment-length",
        detail: `Path segment exceeds ${SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES} UTF-8 bytes.`,
      };
    }
  }
  const lastSlash = path.lastIndexOf("/");
  const parentPath = lastSlash < 0 ? "" : path.slice(0, lastSlash);
  return { ok: true, pathByteLength, parentPath };
}

function resolveMaxArchiveBytes(limit: number | undefined): number | null {
  const resolved = limit ?? SKILL_TREE_ARCHIVE_MAX_BYTES;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > SKILL_TREE_ARCHIVE_MAX_BYTES) {
    return null;
  }
  return resolved;
}

interface PreparedEncodeEntry {
  readonly entry: SkillTreeArchiveEntry;
  readonly pathBytes: Buffer;
  readonly parentPath: string | null;
  readonly payloadByteLength: number;
}

export function encodeSkillTreeArchive(
  entries: ReadonlyArray<SkillTreeArchiveEntry>,
  options?: { readonly maxArchiveBytes?: number },
): SkillTreeArchiveEncodeResult {
  const maxBytes = resolveMaxArchiveBytes(options?.maxArchiveBytes);
  if (maxBytes === null) {
    return fail("too-large", "Requested archive byte cap exceeds supported bounds.");
  }
  if (entries.length === 0 || entries.length > SKILL_TREE_ARCHIVE_MAX_ENTRIES) {
    return fail(
      "invalid-entry-count",
      `Archive entry count ${entries.length} is outside 1..${SKILL_TREE_ARCHIVE_MAX_ENTRIES}.`,
    );
  }

  const prepared: Array<PreparedEncodeEntry> = [];
  let fileCount = 0;
  let directoryCount = 0;
  let totalBytes: number = SKILL_TREE_ARCHIVE_HEADER_BYTES;

  for (const entry of entries) {
    if (!isPermittedSkillTreeArchiveMode(entry.kind, entry.mode)) {
      return fail(
        "invalid-mode",
        `Entry '${entry.path}' has disallowed mode 0o${entry.mode.toString(8)}.`,
      );
    }
    if (entry.path === "" && entry.kind !== "directory") {
      return fail("invalid-root", "Root entry must be a directory.");
    }
    const validatedPath = validateSkillTreeArchivePath(entry.path, entry.kind);
    if (!validatedPath.ok) {
      return validatedPath;
    }
    let payloadByteLength = 0;
    if (entry.kind === "file") {
      fileCount += 1;
      if (fileCount > SKILL_TREE_ARCHIVE_MAX_FILES) {
        return fail("limit-exceeded", `File count exceeds ${SKILL_TREE_ARCHIVE_MAX_FILES}.`);
      }
      payloadByteLength = entry.bytes.byteLength;
      if (payloadByteLength > SKILL_TREE_ARCHIVE_MAX_FILE_BYTES) {
        return fail(
          "limit-exceeded",
          `File '${entry.path}' exceeds ${SKILL_TREE_ARCHIVE_MAX_FILE_BYTES} bytes.`,
        );
      }
    } else {
      directoryCount += 1;
    }
    totalBytes += skillTreeArchiveRecordByteLength(validatedPath.pathByteLength, payloadByteLength);
    if (totalBytes > maxBytes) {
      return fail("too-large", `Encoded archive exceeds ${maxBytes} bytes.`);
    }
    prepared.push({
      entry,
      pathBytes: entry.path === "" ? EMPTY_BUFFER : Buffer.from(entry.path, "utf8"),
      parentPath: validatedPath.parentPath,
      payloadByteLength,
    });
  }

  prepared.sort((left, right) => Buffer.compare(left.pathBytes, right.pathBytes));

  const root = prepared[0];
  if (root === undefined || root.entry.path !== "" || root.entry.kind !== "directory") {
    return fail("invalid-root", "Archive must begin with the root directory entry.");
  }

  const directories = new Set<string>([""]);
  const siblingValidator = createSkillTreeSiblingNameValidator();
  for (let index = 1; index < prepared.length; index += 1) {
    const previous = prepared[index - 1]!;
    const current = prepared[index]!;
    if (current.entry.path === "") {
      return fail("invalid-root", "Archive contains a duplicate root entry.");
    }
    if (Buffer.compare(previous.pathBytes, current.pathBytes) === 0) {
      return fail("duplicate-path", `Archive contains duplicate path '${current.entry.path}'.`);
    }
    if (current.parentPath !== null && !directories.has(current.parentPath)) {
      return fail(
        "missing-parent",
        `Entry '${current.entry.path}' is missing parent directory '${current.parentPath}'.`,
      );
    }
    const parentPath = current.parentPath ?? "";
    const leafName =
      parentPath === "" ? current.entry.path : current.entry.path.slice(parentPath.length + 1);
    const collision = siblingValidator.register(parentPath, leafName);
    if (collision !== null) {
      return fail(
        "folded-sibling-collision",
        `Entry '${current.entry.path}' collides with sibling '${collision.existingName}' under NFKC case folding.`,
      );
    }
    if (current.entry.kind === "directory") {
      directories.add(current.entry.path);
    }
  }

  // Allocate an unpooled Uint8Array so slices never retain a shared Node Buffer slab.
  const output = new Uint8Array(totalBytes);
  const buffer = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  MAGIC_BYTES.copy(buffer, 0);
  buffer.writeUInt16BE(SKILL_TREE_ARCHIVE_VERSION, 8);
  buffer.writeUInt16BE(0, 10);
  buffer.writeUInt32BE(prepared.length, 12);
  buffer.writeUInt32BE(totalBytes, 16);

  let offset: number = SKILL_TREE_ARCHIVE_HEADER_BYTES;
  for (const item of prepared) {
    const rawKind =
      item.entry.kind === "directory"
        ? SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY
        : SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE;
    buffer.writeUInt8(rawKind, offset);
    buffer.writeUInt8(0, offset + 1);
    buffer.writeUInt16BE(maskSkillTreeArchiveMode(item.entry.mode), offset + 2);
    buffer.writeUInt16BE(item.pathBytes.byteLength, offset + 4);
    buffer.writeUInt32BE(item.payloadByteLength, offset + 6);
    offset += SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES;
    if (item.pathBytes.byteLength > 0) {
      item.pathBytes.copy(buffer, offset);
      offset += item.pathBytes.byteLength;
    }
    if (item.entry.kind === "file" && item.payloadByteLength > 0) {
      output.set(item.entry.bytes, offset);
      offset += item.payloadByteLength;
    }
  }

  return {
    ok: true,
    archive: {
      version: SKILL_TREE_ARCHIVE_VERSION,
      bytes: output,
      sha256: sha256Digest(output),
      byteLength: totalBytes,
      entryCount: prepared.length,
      fileCount,
      directoryCount,
    },
  };
}

export function decodeSkillTreeArchive(
  bytes: Uint8Array,
  options?: { readonly maxArchiveBytes?: number },
): SkillTreeArchiveDecodeResult {
  const maxBytes = resolveMaxArchiveBytes(options?.maxArchiveBytes);
  if (maxBytes === null) {
    return fail("too-large", "Requested archive byte cap exceeds supported bounds.");
  }
  if (bytes.byteLength > maxBytes) {
    return fail("too-large", `Archive size ${bytes.byteLength} exceeds ${maxBytes} bytes.`);
  }
  if (bytes.byteLength < SKILL_TREE_ARCHIVE_HEADER_BYTES) {
    return fail("truncated", "Archive is shorter than the fixed header.");
  }

  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.subarray(0, MAGIC_BYTES.byteLength).compare(MAGIC_BYTES) !== 0) {
    return fail("invalid-magic", "Archive magic bytes do not match.");
  }
  const version = view.readUInt16BE(8);
  if (version !== SKILL_TREE_ARCHIVE_VERSION) {
    return fail("unsupported-version", `Unsupported archive version ${version}.`);
  }
  const flags = view.readUInt16BE(10);
  if (flags !== 0) {
    return fail("unsupported-flags", `Unsupported archive flags 0x${flags.toString(16)}.`);
  }
  const entryCount = view.readUInt32BE(12);
  if (entryCount === 0 || entryCount > SKILL_TREE_ARCHIVE_MAX_ENTRIES) {
    return fail(
      "invalid-entry-count",
      `Archive entry count ${entryCount} is outside 1..${SKILL_TREE_ARCHIVE_MAX_ENTRIES}.`,
    );
  }
  const totalBytes = view.readUInt32BE(16);
  if (totalBytes > maxBytes) {
    return fail("too-large", `Header totalBytes ${totalBytes} exceeds ${maxBytes}.`);
  }
  if (totalBytes > bytes.byteLength) {
    return fail("truncated", "Header totalBytes exceeds available bytes.");
  }
  if (totalBytes < bytes.byteLength) {
    return fail("trailing-bytes", "Archive has trailing bytes past header totalBytes.");
  }

  const entries: Array<SkillTreeArchiveEntry> = [];
  const directories = new Set<string>();
  const siblingValidator = createSkillTreeSiblingNameValidator();
  let previousPathBytes: Buffer = EMPTY_BUFFER;
  let fileCount = 0;
  let directoryCount = 0;
  let offset: number = SKILL_TREE_ARCHIVE_HEADER_BYTES;

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES > totalBytes) {
      return fail("truncated", `Record ${index} header is truncated.`);
    }
    const rawKind = view.readUInt8(offset);
    let kind: SkillTreeArchiveEntryKind;
    if (rawKind === SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY) {
      kind = "directory";
    } else if (rawKind === SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE) {
      kind = "file";
    } else {
      return fail("invalid-entry-kind", `Record ${index} has unknown kind ${rawKind}.`);
    }
    const reserved = view.readUInt8(offset + 1);
    if (reserved !== 0) {
      return fail("invalid-record-reserved", `Record ${index} has non-zero reserved byte.`);
    }
    const mode = view.readUInt16BE(offset + 2);
    if (!isPermittedSkillTreeArchiveMode(kind, mode)) {
      return fail("invalid-mode", `Record ${index} has disallowed mode 0o${mode.toString(8)}.`);
    }
    const pathLength = view.readUInt16BE(offset + 4);
    const payloadLength = view.readUInt32BE(offset + 6);
    offset += SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES;

    if (kind === "directory" && payloadLength !== 0) {
      return fail("invalid-directory-payload", `Directory record ${index} must have zero payload.`);
    }
    if (kind === "file" && payloadLength > SKILL_TREE_ARCHIVE_MAX_FILE_BYTES) {
      return fail(
        "limit-exceeded",
        `File record ${index} payload ${payloadLength} exceeds ${SKILL_TREE_ARCHIVE_MAX_FILE_BYTES}.`,
      );
    }
    if (offset + pathLength > totalBytes) {
      return fail("truncated", `Record ${index} path is truncated.`);
    }
    const pathBytes = view.subarray(offset, offset + pathLength);
    offset += pathLength;

    if (offset + payloadLength > totalBytes) {
      return fail("truncated", `Record ${index} payload is truncated.`);
    }
    const payloadBytes = bytes.subarray(offset, offset + payloadLength);
    offset += payloadLength;

    let path: string;
    try {
      path = STRICT_UTF8_DECODER.decode(pathBytes);
    } catch {
      return fail("invalid-path", `Record ${index} path is not valid UTF-8.`);
    }

    if (index === 0) {
      if (kind !== "directory" || path !== "") {
        return fail("invalid-root", "First archive record must be the root directory.");
      }
      directories.add("");
      directoryCount += 1;
      entries.push({ kind: "directory", path: "", mode });
    } else {
      if (path === "") {
        return fail("invalid-root", `Record ${index} repeats empty root path.`);
      }
      const validatedPath = validateSkillTreeArchivePath(path, kind);
      if (!validatedPath.ok) {
        return validatedPath;
      }
      const order = Buffer.compare(previousPathBytes, pathBytes);
      if (order === 0) {
        return fail("duplicate-path", `Archive contains duplicate path '${path}'.`);
      }
      if (order > 0) {
        return fail("unsorted-entries", `Archive path '${path}' is out of canonical order.`);
      }
      if (validatedPath.parentPath !== null && !directories.has(validatedPath.parentPath)) {
        return fail(
          "missing-parent",
          `Entry '${path}' is missing parent directory '${validatedPath.parentPath}'.`,
        );
      }
      const parentPath = validatedPath.parentPath ?? "";
      const leafName = parentPath === "" ? path : path.slice(parentPath.length + 1);
      const collision = siblingValidator.register(parentPath, leafName);
      if (collision !== null) {
        return fail(
          "folded-sibling-collision",
          `Entry '${path}' collides with sibling '${collision.existingName}' under NFKC case folding.`,
        );
      }
      if (kind === "directory") {
        directories.add(path);
        directoryCount += 1;
        entries.push({ kind: "directory", path, mode });
      } else {
        fileCount += 1;
        if (fileCount > SKILL_TREE_ARCHIVE_MAX_FILES) {
          return fail("limit-exceeded", `File count exceeds ${SKILL_TREE_ARCHIVE_MAX_FILES}.`);
        }
        entries.push({ kind: "file", path, mode, bytes: payloadBytes });
      }
    }
    previousPathBytes = pathBytes;
  }

  if (offset !== totalBytes) {
    return fail("trailing-bytes", "Archive has trailing bytes after the final record.");
  }

  return {
    ok: true,
    archive: {
      version: SKILL_TREE_ARCHIVE_VERSION,
      byteLength: totalBytes,
      entryCount,
      fileCount,
      directoryCount,
      entries,
    },
  };
}
