import { assert, describe, it } from "@effect/vitest";

import {
  SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY,
  SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAGIC,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_DEPTH,
  SKILL_TREE_ARCHIVE_MAX_ENTRIES,
  SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
  SKILL_TREE_ARCHIVE_MAX_FILES,
  SKILL_TREE_ARCHIVE_MAX_PATH_BYTES,
  SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_VERSION,
  decodeSkillTreeArchive,
  encodeSkillTreeArchive,
  isPermittedSkillTreeArchiveMode,
  maskSkillTreeArchiveMode,
  skillTreeArchiveRecordByteLength,
  type SkillTreeArchiveEntry,
  type SkillTreeArchiveErrorReason,
} from "./skillTreeArchive.ts";

interface RawArchiveRecord {
  readonly kind: number;
  readonly reserved?: number;
  readonly mode: number;
  readonly path: string | Uint8Array;
  readonly payload?: Uint8Array;
  readonly declaredPathLength?: number;
  readonly declaredPayloadLength?: number;
}

function buildRawArchive(input: {
  readonly magic?: Uint8Array | string;
  readonly version?: number;
  readonly flags?: number;
  readonly declaredEntryCount?: number;
  readonly declaredTotalBytes?: number;
  readonly records: ReadonlyArray<RawArchiveRecord>;
  readonly trailingBytes?: Uint8Array;
}): Uint8Array {
  const recordBuffers = input.records.map((record) => {
    const pathBytes =
      typeof record.path === "string" ? Buffer.from(record.path, "utf8") : Buffer.from(record.path);
    const payloadBytes = record.payload ? Buffer.from(record.payload) : Buffer.alloc(0);
    const header = Buffer.alloc(SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES);
    header.writeUInt8(record.kind, 0);
    header.writeUInt8(record.reserved ?? 0, 1);
    header.writeUInt16BE(record.mode, 2);
    header.writeUInt16BE(record.declaredPathLength ?? pathBytes.byteLength, 4);
    header.writeUInt32BE(record.declaredPayloadLength ?? payloadBytes.byteLength, 6);
    return Buffer.concat([header, pathBytes, payloadBytes]);
  });
  const body = Buffer.concat(recordBuffers);
  const trailing = input.trailingBytes ? Buffer.from(input.trailingBytes) : Buffer.alloc(0);
  const actualTotal = SKILL_TREE_ARCHIVE_HEADER_BYTES + body.byteLength + trailing.byteLength;
  const header = Buffer.alloc(SKILL_TREE_ARCHIVE_HEADER_BYTES);
  const magicBytes =
    input.magic === undefined
      ? Buffer.from(SKILL_TREE_ARCHIVE_MAGIC, "ascii")
      : typeof input.magic === "string"
        ? Buffer.from(input.magic, "ascii")
        : Buffer.from(input.magic);
  magicBytes.copy(header, 0, 0, Math.min(8, magicBytes.byteLength));
  header.writeUInt16BE(input.version ?? SKILL_TREE_ARCHIVE_VERSION, 8);
  header.writeUInt16BE(input.flags ?? 0, 10);
  header.writeUInt32BE(input.declaredEntryCount ?? input.records.length, 12);
  header.writeUInt32BE(input.declaredTotalBytes ?? actualTotal, 16);
  return new Uint8Array(Buffer.concat([header, body, trailing]));
}

const ROOT_RECORD: RawArchiveRecord = {
  kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY,
  mode: 0o755,
  path: "",
};

describe("skillTreeArchive", () => {
  it("encodes and decodes a tree with files, empty directories, unicode names, and exact masked modes deterministically", () => {
    const entriesA: ReadonlyArray<SkillTreeArchiveEntry> = [
      { kind: "directory", path: "", mode: 0o750 },
      { kind: "directory", path: "empty", mode: 0o700 },
      { kind: "directory", path: "bin", mode: 0o755 },
      {
        kind: "file",
        path: "bin/run.sh",
        mode: 0o755,
        bytes: new TextEncoder().encode("#!/bin/sh\necho hi\n"),
      },
      {
        kind: "file",
        path: "SKILL.md",
        mode: 0o640,
        bytes: new TextEncoder().encode("# Skill\n"),
      },
      { kind: "directory", path: "readonly", mode: 0o500 },
      {
        kind: "file",
        path: "readonly/data.bin",
        mode: 0o400,
        bytes: new Uint8Array([0, 1, 2, 254, 255]),
      },
      {
        kind: "file",
        path: "notes/café-🚀.txt",
        mode: 0o644,
        bytes: new Uint8Array(0),
      },
      { kind: "directory", path: "notes", mode: 0o755 },
    ];
    const entriesB = [...entriesA].toReversed();

    const encodedA = encodeSkillTreeArchive(entriesA);
    const encodedB = encodeSkillTreeArchive(entriesB);
    assert.isTrue(encodedA.ok);
    assert.isTrue(encodedB.ok);
    if (!encodedA.ok || !encodedB.ok) return;

    assert.strictEqual(encodedA.archive.version, SKILL_TREE_ARCHIVE_VERSION);
    assert.strictEqual(encodedA.archive.sha256, encodedB.archive.sha256);
    assert.deepStrictEqual(encodedA.archive.bytes, encodedB.archive.bytes);
    assert.strictEqual(encodedA.archive.entryCount, 9);
    assert.strictEqual(encodedA.archive.fileCount, 4);
    assert.strictEqual(encodedA.archive.directoryCount, 5);
    assert.strictEqual(encodedA.archive.byteLength, encodedA.archive.bytes.byteLength);

    // Verify exact framed size formula matches encoded byteLength.
    const expectedSize = entriesA.reduce<number>(
      (sum, entry) =>
        sum +
        skillTreeArchiveRecordByteLength(
          Buffer.byteLength(entry.path, "utf8"),
          entry.kind === "file" ? entry.bytes.byteLength : 0,
        ),
      SKILL_TREE_ARCHIVE_HEADER_BYTES,
    );
    assert.strictEqual(encodedA.archive.byteLength, expectedSize);

    // Decode from a non-zero byteOffset subarray to verify zero-copy offset handling.
    const padded = new Uint8Array(encodedA.archive.byteLength + 17);
    padded.set(encodedA.archive.bytes, 11);
    const sliced = padded.subarray(11, 11 + encodedA.archive.byteLength);
    const decoded = decodeSkillTreeArchive(sliced);
    assert.isTrue(decoded.ok);
    if (!decoded.ok) return;

    assert.strictEqual(decoded.archive.version, SKILL_TREE_ARCHIVE_VERSION);
    assert.strictEqual(decoded.archive.entryCount, 9);
    assert.strictEqual(decoded.archive.fileCount, 4);
    assert.strictEqual(decoded.archive.directoryCount, 5);
    assert.deepStrictEqual(
      decoded.archive.entries.map((entry) => [
        entry.path,
        entry.kind,
        entry.mode,
        entry.kind === "file" ? Array.from(entry.bytes) : null,
      ]),
      [
        ["", "directory", 0o750, null],
        ["SKILL.md", "file", 0o640, Array.from(new TextEncoder().encode("# Skill\n"))],
        ["bin", "directory", 0o755, null],
        ["bin/run.sh", "file", 0o755, Array.from(new TextEncoder().encode("#!/bin/sh\necho hi\n"))],
        ["empty", "directory", 0o700, null],
        ["notes", "directory", 0o755, null],
        ["notes/café-🚀.txt", "file", 0o644, []],
        ["readonly", "directory", 0o500, null],
        ["readonly/data.bin", "file", 0o400, [0, 1, 2, 254, 255]],
      ],
    );
  });

  it("supports an empty root directory and masks modes strictly to 0o777", () => {
    assert.strictEqual(maskSkillTreeArchiveMode(0o104755), 0o755);
    assert.strictEqual(maskSkillTreeArchiveMode(0o042750), 0o750);
    assert.strictEqual(maskSkillTreeArchiveMode(0o001644), 0o644);
    assert.isTrue(isPermittedSkillTreeArchiveMode("directory", 0o500));
    assert.isTrue(isPermittedSkillTreeArchiveMode("directory", 0o777));
    assert.isFalse(isPermittedSkillTreeArchiveMode("directory", 0o400));
    assert.isFalse(isPermittedSkillTreeArchiveMode("directory", 0o2755));
    assert.isTrue(isPermittedSkillTreeArchiveMode("file", 0o400));
    assert.isTrue(isPermittedSkillTreeArchiveMode("file", 0o777));
    assert.isFalse(isPermittedSkillTreeArchiveMode("file", 0o200));
    assert.isFalse(isPermittedSkillTreeArchiveMode("file", 0o4755));

    const encoded = encodeSkillTreeArchive([{ kind: "directory", path: "", mode: 0o500 }]);
    assert.isTrue(encoded.ok);
    if (!encoded.ok) return;
    const legacyV1 = Buffer.from(
      "5433534b4152430000010000000000010000001e01000140000000000000",
      "hex",
    );
    assert.deepStrictEqual(Buffer.from(encoded.archive.bytes), legacyV1);
    const decoded = decodeSkillTreeArchive(legacyV1);
    assert.isTrue(decoded.ok);
    if (!decoded.ok) return;
    assert.deepStrictEqual(decoded.archive.entries, [{ kind: "directory", path: "", mode: 0o500 }]);
  });

  it("admits exact depth, wide entry count, and 16 MiB archive byte boundaries and rejects one past each", () => {
    // 1. Exact max depth (16 dirs + file inside depth-16 dir).
    const deepEntries: Array<SkillTreeArchiveEntry> = [
      { kind: "directory", path: "", mode: 0o755 },
    ];
    const segments: Array<string> = [];
    for (let depth = 1; depth <= SKILL_TREE_ARCHIVE_MAX_DEPTH; depth += 1) {
      segments.push(`d${depth}`);
      deepEntries.push({ kind: "directory", path: segments.join("/"), mode: 0o755 });
    }
    deepEntries.push({
      kind: "file",
      path: `${segments.join("/")}/leaf.txt`,
      mode: 0o644,
      bytes: new Uint8Array([42]),
    });
    const deepEncoded = encodeSkillTreeArchive(deepEntries);
    assert.isTrue(deepEncoded.ok);
    if (!deepEncoded.ok) return;
    assert.isTrue(decodeSkillTreeArchive(deepEncoded.archive.bytes).ok);

    // Depth 17 directory is rejected.
    const tooDeepDir = encodeSkillTreeArchive([
      ...deepEntries,
      { kind: "directory", path: `${segments.join("/")}/d17`, mode: 0o755 },
    ]);
    assert.isFalse(tooDeepDir.ok);
    if (!tooDeepDir.ok) {
      assert.strictEqual(tooDeepDir.reason, "limit-exceeded");
    }

    // 2. Exact max entries (root + 8704 empty directories = 8705).
    const wideEntries: Array<SkillTreeArchiveEntry> = [
      { kind: "directory", path: "", mode: 0o755 },
    ];
    for (let index = 0; index < SKILL_TREE_ARCHIVE_MAX_ENTRIES - 1; index += 1) {
      wideEntries.push({ kind: "directory", path: `d${index}`, mode: 0o755 });
    }
    const wideEncoded = encodeSkillTreeArchive(wideEntries);
    assert.isTrue(wideEncoded.ok);
    if (!wideEncoded.ok) return;
    const wideDecoded = decodeSkillTreeArchive(wideEncoded.archive.bytes);
    assert.isTrue(wideDecoded.ok);
    if (wideDecoded.ok) {
      assert.strictEqual(wideDecoded.archive.entryCount, SKILL_TREE_ARCHIVE_MAX_ENTRIES);
    }

    const tooWide = encodeSkillTreeArchive([
      ...wideEntries,
      { kind: "directory", path: "extra", mode: 0o755 },
    ]);
    assert.isFalse(tooWide.ok);
    if (!tooWide.ok) {
      assert.strictEqual(tooWide.reason, "invalid-entry-count");
    }

    // 3. Exact 16 MiB total encoded archive size (2 files: 8 MiB + exact remainder) vs +1 byte.
    const overhead =
      SKILL_TREE_ARCHIVE_HEADER_BYTES +
      skillTreeArchiveRecordByteLength(0, 0) +
      skillTreeArchiveRecordByteLength(1, 0) +
      skillTreeArchiveRecordByteLength(1, 0);
    const firstPayload = new Uint8Array(SKILL_TREE_ARCHIVE_MAX_FILE_BYTES);
    const secondPayload = new Uint8Array(
      SKILL_TREE_ARCHIVE_MAX_BYTES - overhead - SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
    );
    const exactCap = encodeSkillTreeArchive([
      { kind: "directory", path: "", mode: 0o755 },
      { kind: "file", path: "a", mode: 0o644, bytes: firstPayload },
      { kind: "file", path: "b", mode: 0o644, bytes: secondPayload },
    ]);
    assert.isTrue(exactCap.ok);
    if (!exactCap.ok) return;
    assert.strictEqual(exactCap.archive.byteLength, SKILL_TREE_ARCHIVE_MAX_BYTES);
    assert.isTrue(decodeSkillTreeArchive(exactCap.archive.bytes).ok);

    const overCap = encodeSkillTreeArchive([
      { kind: "directory", path: "", mode: 0o755 },
      { kind: "file", path: "a", mode: 0o644, bytes: firstPayload },
      { kind: "file", path: "b", mode: 0o644, bytes: new Uint8Array(secondPayload.byteLength + 1) },
    ]);
    assert.isFalse(overCap.ok);
    if (!overCap.ok) {
      assert.strictEqual(overCap.reason, "too-large");
    }
  });

  const malformedCases: ReadonlyArray<
    readonly [name: string, bytes: () => Uint8Array, expectedReason: SkillTreeArchiveErrorReason]
  > = [
    ["empty input", () => new Uint8Array(0), "truncated"],
    ["19-byte truncated header", () => new Uint8Array(19), "truncated"],
    [
      "wrong magic bytes",
      () => buildRawArchive({ magic: "BADMAGIC", records: [ROOT_RECORD] }),
      "invalid-magic",
    ],
    [
      "version 0",
      () => buildRawArchive({ version: 0, records: [ROOT_RECORD] }),
      "unsupported-version",
    ],
    [
      "version 2",
      () => buildRawArchive({ version: 2, records: [ROOT_RECORD] }),
      "unsupported-version",
    ],
    [
      "non-zero flags (compression/extension bit)",
      () => buildRawArchive({ flags: 1, records: [ROOT_RECORD] }),
      "unsupported-flags",
    ],
    [
      "zero entryCount",
      () => buildRawArchive({ declaredEntryCount: 0, records: [] }),
      "invalid-entry-count",
    ],
    [
      "entryCount exceeds max entries",
      () =>
        buildRawArchive({
          declaredEntryCount: SKILL_TREE_ARCHIVE_MAX_ENTRIES + 1,
          records: [ROOT_RECORD],
        }),
      "invalid-entry-count",
    ],
    [
      "archive exceeds 16 MiB cap",
      () => new Uint8Array(SKILL_TREE_ARCHIVE_MAX_BYTES + 1),
      "too-large",
    ],
    [
      "header totalBytes exceeds 16 MiB cap",
      () =>
        buildRawArchive({
          declaredTotalBytes: SKILL_TREE_ARCHIVE_MAX_BYTES + 1,
          records: [ROOT_RECORD],
        }),
      "too-large",
    ],
    [
      "header totalBytes greater than actual byteLength",
      () =>
        buildRawArchive({
          declaredTotalBytes: SKILL_TREE_ARCHIVE_HEADER_BYTES + 20,
          records: [ROOT_RECORD],
        }),
      "truncated",
    ],
    [
      "header totalBytes smaller than actual byteLength (trailing bytes)",
      () =>
        buildRawArchive({
          declaredTotalBytes: SKILL_TREE_ARCHIVE_HEADER_BYTES + 10,
          records: [ROOT_RECORD],
          trailingBytes: new Uint8Array([0x00]),
        }),
      "trailing-bytes",
    ],
    [
      "extra bytes after declared entryCount records with matching totalBytes",
      () =>
        buildRawArchive({
          declaredEntryCount: 1,
          records: [ROOT_RECORD],
          trailingBytes: new Uint8Array([0xaa, 0xbb]),
        }),
      "trailing-bytes",
    ],
    [
      "declared entryCount greater than records present",
      () => buildRawArchive({ declaredEntryCount: 2, records: [ROOT_RECORD] }),
      "truncated",
    ],
    [
      "truncated record header",
      () => {
        const raw = buildRawArchive({
          declaredEntryCount: 2,
          records: [ROOT_RECORD],
          trailingBytes: new Uint8Array(9),
        });
        return raw;
      },
      "truncated",
    ],
    [
      "truncated record path",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o644,
              path: "ab",
              declaredPathLength: 5,
            },
          ],
        }),
      "truncated",
    ],
    [
      "truncated record payload",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o644,
              path: "a.txt",
              payload: new Uint8Array([1, 2]),
              declaredPayloadLength: 10,
            },
          ],
        }),
      "truncated",
    ],
    [
      "unknown entry kind 0",
      () =>
        buildRawArchive({
          records: [ROOT_RECORD, { kind: 0, mode: 0o644, path: "bad" }],
        }),
      "invalid-entry-kind",
    ],
    [
      "unsupported symlink entry kind 3",
      () =>
        buildRawArchive({
          records: [ROOT_RECORD, { kind: 3, mode: 0o777, path: "link" }],
        }),
      "invalid-entry-kind",
    ],
    [
      "non-zero reserved byte in record header",
      () =>
        buildRawArchive({
          records: [{ ...ROOT_RECORD, reserved: 1 }],
        }),
      "invalid-record-reserved",
    ],
    [
      "setuid bit on file mode (0o4755)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o4755, path: "a" },
          ],
        }),
      "invalid-mode",
    ],
    [
      "setgid bit on file mode (0o2755)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o2755, path: "a" },
          ],
        }),
      "invalid-mode",
    ],
    [
      "sticky bit on directory mode (0o1755)",
      () =>
        buildRawArchive({
          records: [{ kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o1755, path: "" }],
        }),
      "invalid-mode",
    ],
    [
      "setgid bit on directory mode (0o2755)",
      () =>
        buildRawArchive({
          records: [{ kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o2755, path: "" }],
        }),
      "invalid-mode",
    ],
    [
      "file type bits in mode field (0o100644)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o100644 & 0xffff, path: "a" },
          ],
        }),
      "invalid-mode",
    ],
    [
      "unreadable directory mode missing owner r+x (0o400)",
      () =>
        buildRawArchive({
          records: [{ kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o400, path: "" }],
        }),
      "invalid-mode",
    ],
    [
      "unreadable file mode missing owner r (0o200)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o200, path: "a" },
          ],
        }),
      "invalid-mode",
    ],
    [
      "root record is a file instead of a directory",
      () =>
        buildRawArchive({
          records: [{ kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "" }],
        }),
      "invalid-root",
    ],
    [
      "first record has non-empty path",
      () =>
        buildRawArchive({
          records: [{ kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "sub" }],
        }),
      "invalid-root",
    ],
    [
      "second record has empty path",
      () =>
        buildRawArchive({
          records: [ROOT_RECORD, ROOT_RECORD],
        }),
      "invalid-root",
    ],
    [
      "directory record with non-zero payload",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY,
              mode: 0o755,
              path: "sub",
              payload: new Uint8Array([1]),
            },
          ],
        }),
      "invalid-directory-payload",
    ],
    [
      "invalid UTF-8 path bytes",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o644,
              path: new Uint8Array([0xff, 0xfe]),
            },
          ],
        }),
      "invalid-path",
    ],
    [
      "absolute path with leading slash",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "/etc/passwd" },
          ],
        }),
      "invalid-path",
    ],
    [
      "path with trailing slash",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "sub/" },
          ],
        }),
      "invalid-path",
    ],
    [
      "path with empty segment (double slash)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "a" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "a//b" },
          ],
        }),
      "invalid-path",
    ],
    [
      "path with dot segment",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "./a" },
          ],
        }),
      "invalid-path",
    ],
    [
      "path escaping with ..",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "../escape" },
          ],
        }),
      "invalid-path",
    ],
    [
      "nested .. escape segment",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "a" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "a/../escape" },
          ],
        }),
      "invalid-path",
    ],
    [
      "NUL byte inside path",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "a\0b" },
          ],
        }),
      "invalid-path",
    ],
    [
      ".git segment (lowercase)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: ".git" },
          ],
        }),
      "invalid-path",
    ],
    [
      ".GIT segment (mixed case nested)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "sub" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "sub/.GiT" },
          ],
        }),
      "invalid-path",
    ],
    [
      "segment exceeding 255 UTF-8 bytes",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "a".repeat(256) },
          ],
        }),
      "invalid-path",
    ],
    [
      "path exceeding 4096 UTF-8 bytes",
      () => {
        const seg = "a".repeat(255);
        const records: Array<RawArchiveRecord> = [ROOT_RECORD];
        const parts: Array<string> = [];
        for (let depth = 0; depth < 16; depth += 1) {
          parts.push(seg);
          records.push({
            kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY,
            mode: 0o755,
            path: parts.join("/"),
          });
        }
        const leafPath = `${parts.join("/")}/${seg}`;
        records.push({
          kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
          mode: 0o644,
          path: leafPath,
        });
        assert.isAbove(Buffer.byteLength(leafPath, "utf8"), SKILL_TREE_ARCHIVE_MAX_PATH_BYTES);
        return buildRawArchive({ records });
      },
      "limit-exceeded",
    ],
    [
      "duplicate path",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "SKILL.md" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "SKILL.md" },
          ],
        }),
      "duplicate-path",
    ],
    [
      "duplicate path with different kind (dir then file)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY, mode: 0o755, path: "same" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "same" },
          ],
        }),
      "duplicate-path",
    ],
    [
      "unsorted entries",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "b.txt" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "a.txt" },
          ],
        }),
      "unsorted-entries",
    ],
    [
      "missing parent directory",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "sub/file.txt" },
          ],
        }),
      "missing-parent",
    ],
    [
      "parent path is a file instead of a directory",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "sub" },
            { kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE, mode: 0o644, path: "sub/file.txt" },
          ],
        }),
      "missing-parent",
    ],
    [
      "directory depth exceeds maxDepth (17)",
      () => {
        const records: Array<RawArchiveRecord> = [ROOT_RECORD];
        const parts: Array<string> = [];
        for (let depth = 1; depth <= SKILL_TREE_ARCHIVE_MAX_DEPTH + 1; depth += 1) {
          parts.push(`d${depth}`);
          records.push({
            kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_DIRECTORY,
            mode: 0o755,
            path: parts.join("/"),
          });
        }
        return buildRawArchive({ records });
      },
      "limit-exceeded",
    ],
    [
      "file count exceeds maxFiles (513)",
      () => {
        const records: Array<RawArchiveRecord> = [ROOT_RECORD];
        for (let index = 0; index < SKILL_TREE_ARCHIVE_MAX_FILES + 1; index += 1) {
          records.push({
            kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
            mode: 0o644,
            path: `f${String(index).padStart(4, "0")}`,
          });
        }
        return buildRawArchive({ records });
      },
      "limit-exceeded",
    ],
    [
      "single file payload exceeds maxFileBytes (8 MiB + 1)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o644,
              path: "big.bin",
              payload: new Uint8Array(SKILL_TREE_ARCHIVE_MAX_FILE_BYTES + 1),
            },
          ],
        }),
      "limit-exceeded",
    ],
    [
      "folded sibling collision (case: Notes beside notes)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "Notes",
              payload: Uint8Array.of(1),
            },
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "notes",
              payload: Uint8Array.of(2),
            },
          ],
        }),
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (NFC beside NFD: caf\\u00e9 vs cafe\\u0301)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "cafe\u0301",
              payload: Uint8Array.of(1),
            },
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "caf\u00e9",
              payload: Uint8Array.of(2),
            },
          ],
        }),
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (NFKC: ff beside \\ufb00)",
      () =>
        buildRawArchive({
          records: [
            ROOT_RECORD,
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "ff",
              payload: Uint8Array.of(1),
            },
            {
              kind: SKILL_TREE_ARCHIVE_ENTRY_KIND_FILE,
              mode: 0o640,
              path: "\ufb00",
              payload: Uint8Array.of(2),
            },
          ],
        }),
      "folded-sibling-collision",
    ],
  ];

  it.each(malformedCases)("refuses malformed archive: %s", (_name, makeBytes, expectedReason) => {
    const result = decodeSkillTreeArchive(makeBytes());
    assert.isFalse(result.ok);
    if (!result.ok) {
      assert.strictEqual(result.reason, expectedReason);
    }
  });

  const invalidEncodeCases: ReadonlyArray<
    readonly [
      name: string,
      entries: ReadonlyArray<SkillTreeArchiveEntry>,
      expectedReason: SkillTreeArchiveErrorReason,
    ]
  > = [
    ["empty entries", [], "invalid-entry-count"],
    [
      "missing root directory",
      [{ kind: "file", path: "a", mode: 0o644, bytes: new Uint8Array(0) }],
      "invalid-root",
    ],
    [
      "file at root path",
      [{ kind: "file", path: "", mode: 0o644, bytes: new Uint8Array(0) }],
      "invalid-root",
    ],
    [
      "duplicate path",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "a", mode: 0o644, bytes: new Uint8Array(0) },
        { kind: "file", path: "a", mode: 0o644, bytes: new Uint8Array(0) },
      ],
      "duplicate-path",
    ],
    [
      "missing parent directory",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "sub/a", mode: 0o644, bytes: new Uint8Array(0) },
      ],
      "missing-parent",
    ],
    [
      "unmasked special bits on mode",
      [{ kind: "directory", path: "", mode: 0o2755 }],
      "invalid-mode",
    ],
    [
      "mode above 32-bit range (2^32 + 0o700)",
      [{ kind: "directory", path: "", mode: 2 ** 32 + 0o700 }],
      "invalid-mode",
    ],
    [
      "file mode above 32-bit range (2^32 + 0o600)",
      [
        { kind: "directory", path: "", mode: 0o700 },
        { kind: "file", path: "a", mode: 2 ** 32 + 0o600, bytes: new Uint8Array(0) },
      ],
      "invalid-mode",
    ],
    [
      "negative mode wrapping bitwise range (-(2^32) + 0o700)",
      [{ kind: "directory", path: "", mode: -(2 ** 32) + 0o700 }],
      "invalid-mode",
    ],
    ["negative mode (-1)", [{ kind: "directory", path: "", mode: -1 }], "invalid-mode"],
    [
      "MAX_SAFE_INTEGER mode",
      [{ kind: "directory", path: "", mode: Number.MAX_SAFE_INTEGER }],
      "invalid-mode",
    ],
    [
      "unreadable file mode",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "a", mode: 0o200, bytes: new Uint8Array(0) },
      ],
      "invalid-mode",
    ],
    [
      "lone surrogate in path",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "bad\ud800name", mode: 0o644, bytes: new Uint8Array(0) },
      ],
      "invalid-path",
    ],
    [
      ".git segment",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "directory", path: ".git", mode: 0o755 },
      ],
      "invalid-path",
    ],
    [
      "folded sibling collision (case: Notes beside notes)",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "Notes", mode: 0o640, bytes: Uint8Array.of(1) },
        { kind: "file", path: "notes", mode: 0o640, bytes: Uint8Array.of(2) },
      ],
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (NFC beside NFD: caf\\u00e9 vs cafe\\u0301)",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "caf\u00e9", mode: 0o640, bytes: Uint8Array.of(1) },
        { kind: "file", path: "cafe\u0301", mode: 0o640, bytes: Uint8Array.of(2) },
      ],
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (NFKC: ff beside \\ufb00)",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "ff", mode: 0o640, bytes: Uint8Array.of(1) },
        { kind: "file", path: "\ufb00", mode: 0o640, bytes: Uint8Array.of(2) },
      ],
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (APFS full fold: stra\\u00dfe beside strasse)",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "strasse", mode: 0o640, bytes: Uint8Array.of(1) },
        { kind: "file", path: "stra\u00dfe", mode: 0o640, bytes: Uint8Array.of(2) },
      ],
      "folded-sibling-collision",
    ],
    [
      "folded sibling collision (APFS full fold: final sigma beside sigma)",
      [
        { kind: "directory", path: "", mode: 0o755 },
        { kind: "file", path: "\u03bf\u03b4\u03bf\u03c2", mode: 0o640, bytes: Uint8Array.of(1) },
        { kind: "file", path: "\u03bf\u03b4\u03bf\u03c3", mode: 0o640, bytes: Uint8Array.of(2) },
      ],
      "folded-sibling-collision",
    ],
  ];

  it.each(invalidEncodeCases)(
    "refuses invalid encode input: %s",
    (_name, entries, expectedReason) => {
      const result = encodeSkillTreeArchive(entries);
      assert.isFalse(result.ok);
      if (!result.ok) {
        assert.strictEqual(result.reason, expectedReason);
      }
    },
  );
});
