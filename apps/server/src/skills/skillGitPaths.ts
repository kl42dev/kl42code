import { sha256Digest } from "../library/libraryRevision.ts";

export const SKILL_EXCLUDE_TEMP_PREFIX = ".t3-skills-exclude.tmp-";
export const SKILL_EXCLUDE_MAX_BYTES = 256 * 1024;
export const SKILL_NEUTRAL_ROOT = ".agents/skills";

export const SKILL_RESERVED_EXCLUDE_LINES = [
  "/.t3-skill-stage-*",
  "/.t3-skill-quarantine-*",
  "/.agents/skills/.t3-skill-swap-*",
] as const;

export const SKILL_RESERVED_INDEX_GLOBS = [
  ".t3-skill-stage-*",
  ".t3-skill-stage-*/**",
  ".t3-skill-quarantine-*",
  ".t3-skill-quarantine-*/**",
  ".agents/skills/.t3-skill-swap-*",
  ".agents/skills/.t3-skill-swap-*/**",
] as const;

export type SkillExcludeRules = {
  readonly managedLinkLeaves: ReadonlyArray<string>;
  readonly slotsInUse: boolean;
};

export type ParsedSkillExcludeBlock = {
  readonly bytes: Uint8Array;
  readonly ruleLines: ReadonlyArray<string> | null;
  readonly crlf: boolean;
  readonly hasTrailingNewline: boolean;
};

export type SkillExcludeParseFailureReason =
  | "invalid-environment-id"
  | "duplicate-or-unbalanced"
  | "malformed-delimiter"
  | "overlapping-delimiter";

export type ParsedSkillExcludeFile =
  | {
      readonly ok: true;
      readonly before: Uint8Array;
      readonly block: ParsedSkillExcludeBlock | null;
      readonly after: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly reason: SkillExcludeParseFailureReason;
    };

export type SkillExcludeEditPlan =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly nextBytes: Uint8Array | null;
      readonly blockPresent: boolean;
      readonly blockDigest: string | null;
      readonly managedLeaves: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly reason: SkillExcludeParseFailureReason | "invalid-leaf" | "too-large";
    };

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const BEGIN_BARE = Buffer.from("# BEGIN T3-SKILLS", "utf8");
const BEGIN_PREFIX = Buffer.from("# BEGIN T3-SKILLS ", "utf8");
const END_BARE = Buffer.from("# END T3-SKILLS", "utf8");
const END_PREFIX = Buffer.from("# END T3-SKILLS ", "utf8");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

function isWellFormedUtf8(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

export function isValidExcludeEnvironmentId(value: string): boolean {
  return (
    value.length > 0 &&
    !CONTROL_CHARACTER.test(value) &&
    !/\s/u.test(value) &&
    isWellFormedUtf8(value) &&
    Buffer.byteLength(value, "utf8") <= 256
  );
}

export function isValidManagedLinkLeaf(leaf: string): boolean {
  return (
    leaf.length > 0 &&
    leaf !== "." &&
    leaf !== ".." &&
    !leaf.includes("/") &&
    !CONTROL_CHARACTER.test(leaf) &&
    isWellFormedUtf8(leaf) &&
    leaf.normalize("NFC") === leaf &&
    Buffer.byteLength(leaf, "utf8") <= 255
  );
}

export function isValidExcludeVerifyPath(relativePath: string): boolean {
  if (
    relativePath.length === 0 ||
    relativePath.startsWith("/") ||
    relativePath.endsWith("/") ||
    CONTROL_CHARACTER.test(relativePath) ||
    !isWellFormedUtf8(relativePath) ||
    Buffer.byteLength(relativePath, "utf8") > 4096
  ) {
    return false;
  }
  return relativePath
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        segment.normalize("NFC") === segment &&
        Buffer.byteLength(segment, "utf8") <= 255,
    );
}

function escapeGitExcludeSegment(segment: string): string {
  return segment.replace(/[\\*?[\]!# ]/gu, "\\$&");
}

export function renderManagedLinkExcludeRule(leaf: string): string | null {
  if (!isValidManagedLinkLeaf(leaf)) return null;
  return `/${SKILL_NEUTRAL_ROOT}/${escapeGitExcludeSegment(leaf)}`;
}

type RawLine = {
  readonly start: number;
  readonly contentEnd: number;
  readonly end: number;
  readonly crlf: boolean;
  readonly hasNewline: boolean;
};

function scanLines(bytes: Uint8Array): RawLine[] {
  const lines: RawLine[] = [];
  let start = 0;
  while (start < bytes.length) {
    let nl = start;
    while (nl < bytes.length && bytes[nl] !== 0x0a) nl += 1;
    const hasNewline = nl < bytes.length;
    const hasCr = nl > start && bytes[nl - 1] === 0x0d;
    const contentEnd = hasCr ? nl - 1 : nl;
    const end = hasNewline ? nl + 1 : nl;
    lines.push({ start, contentEnd, end, crlf: hasNewline && hasCr, hasNewline });
    start = end;
  }
  return lines;
}

function equalsBytes(bytes: Uint8Array, start: number, end: number, expected: Uint8Array): boolean {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[start + i] !== expected[i]) return false;
  }
  return true;
}

function startsWithBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  prefix: Uint8Array,
): boolean {
  if (end - start < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[start + i] !== prefix[i]) return false;
  }
  return true;
}

function trimmedTrailingWhitespaceEnd(bytes: Uint8Array, start: number, end: number): number {
  let cursor = end;
  while (cursor > start && (bytes[cursor - 1] === 0x20 || bytes[cursor - 1] === 0x09)) {
    cursor -= 1;
  }
  return cursor;
}

function isAnyBlockDelimiter(bytes: Uint8Array, start: number, end: number): boolean {
  const trimmed = trimmedTrailingWhitespaceEnd(bytes, start, end);
  return (
    equalsBytes(bytes, start, trimmed, BEGIN_BARE) ||
    equalsBytes(bytes, start, trimmed, END_BARE) ||
    startsWithBytes(bytes, start, trimmed, BEGIN_PREFIX) ||
    startsWithBytes(bytes, start, trimmed, END_PREFIX)
  );
}

function decodeRuleLines(
  bytes: Uint8Array,
  lines: ReadonlyArray<RawLine>,
): ReadonlyArray<string> | null {
  const decoded: string[] = [];
  for (const line of lines) {
    try {
      decoded.push(utf8.decode(bytes.subarray(line.start, line.contentEnd)));
    } catch {
      return null;
    }
  }
  return decoded;
}

export function parseSkillExcludeFile(
  bytes: Uint8Array,
  environmentId: string,
): ParsedSkillExcludeFile {
  if (!isValidExcludeEnvironmentId(environmentId)) {
    return { ok: false, reason: "invalid-environment-id" };
  }
  const beginBytes = Buffer.from(`# BEGIN T3-SKILLS ${environmentId}`, "utf8");
  const endBytes = Buffer.from(`# END T3-SKILLS ${environmentId}`, "utf8");
  const lines = scanLines(bytes);
  let openBeginIndex: number | null = null;
  let found: { readonly beginIndex: number; readonly endIndex: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = trimmedTrailingWhitespaceEnd(bytes, line.start, line.contentEnd);
    const exactBegin = equalsBytes(bytes, line.start, line.contentEnd, beginBytes);
    const exactEnd = equalsBytes(bytes, line.start, line.contentEnd, endBytes);
    if (
      (!exactBegin && equalsBytes(bytes, line.start, trimmed, beginBytes)) ||
      (!exactEnd && equalsBytes(bytes, line.start, trimmed, endBytes))
    ) {
      return { ok: false, reason: "malformed-delimiter" };
    }
    if (exactBegin) {
      if (openBeginIndex !== null || found !== null) {
        return { ok: false, reason: "duplicate-or-unbalanced" };
      }
      openBeginIndex = index;
      continue;
    }
    if (exactEnd) {
      if (openBeginIndex === null) {
        return { ok: false, reason: "duplicate-or-unbalanced" };
      }
      found = { beginIndex: openBeginIndex, endIndex: index };
      openBeginIndex = null;
      continue;
    }
    if (openBeginIndex !== null && isAnyBlockDelimiter(bytes, line.start, line.contentEnd)) {
      return { ok: false, reason: "overlapping-delimiter" };
    }
  }

  if (openBeginIndex !== null) {
    return { ok: false, reason: "duplicate-or-unbalanced" };
  }
  if (found === null) {
    return { ok: true, before: bytes, block: null, after: new Uint8Array(0) };
  }
  const beginLine = lines[found.beginIndex]!;
  const endLine = lines[found.endIndex]!;
  return {
    ok: true,
    before: bytes.subarray(0, beginLine.start),
    block: {
      bytes: bytes.subarray(beginLine.start, endLine.end),
      ruleLines: decodeRuleLines(bytes, lines.slice(found.beginIndex + 1, found.endIndex)),
      crlf: beginLine.crlf,
      hasTrailingNewline: endLine.hasNewline,
    },
    after: bytes.subarray(endLine.end),
  };
}

function sameStringArray(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function planSkillExcludeEdit(input: {
  readonly existing: Uint8Array | null;
  readonly environmentId: string;
  readonly rules: SkillExcludeRules;
}): SkillExcludeEditPlan {
  if (!isValidExcludeEnvironmentId(input.environmentId)) {
    return { ok: false, reason: "invalid-environment-id" };
  }
  const leafSet = new Set<string>();
  for (const leaf of input.rules.managedLinkLeaves) {
    if (!isValidManagedLinkLeaf(leaf)) {
      return { ok: false, reason: "invalid-leaf" };
    }
    leafSet.add(leaf);
  }
  const managedLeaves = [...leafSet].toSorted(compareCodeUnits);
  const wantBlock = input.rules.slotsInUse || managedLeaves.length > 0;
  const desiredRuleLines = wantBlock
    ? [
        ...SKILL_RESERVED_EXCLUDE_LINES,
        ...managedLeaves.map((leaf) => `/${SKILL_NEUTRAL_ROOT}/${escapeGitExcludeSegment(leaf)}`),
      ]
    : [];
  const blockDigest = wantBlock
    ? sha256Digest(
        [
          `# BEGIN T3-SKILLS ${input.environmentId}`,
          ...desiredRuleLines,
          `# END T3-SKILLS ${input.environmentId}`,
        ].join("\n") + "\n",
      )
    : null;

  const parsed = parseSkillExcludeFile(input.existing ?? new Uint8Array(0), input.environmentId);
  if (!parsed.ok) return parsed;

  if (!wantBlock) {
    if (parsed.block === null) {
      return {
        ok: true,
        changed: false,
        nextBytes: null,
        blockPresent: false,
        blockDigest: null,
        managedLeaves,
      };
    }
    const nextBytes = concatBytes([parsed.before, parsed.after]);
    if (nextBytes.byteLength > SKILL_EXCLUDE_MAX_BYTES) {
      return { ok: false, reason: "too-large" };
    }
    return {
      ok: true,
      changed: true,
      nextBytes,
      blockPresent: false,
      blockDigest: null,
      managedLeaves,
    };
  }

  if (
    parsed.block !== null &&
    parsed.block.ruleLines !== null &&
    sameStringArray(parsed.block.ruleLines, desiredRuleLines)
  ) {
    return {
      ok: true,
      changed: false,
      nextBytes: null,
      blockPresent: true,
      blockDigest,
      managedLeaves,
    };
  }

  const eol =
    parsed.block !== null
      ? parsed.block.crlf
        ? "\r\n"
        : "\n"
      : input.existing !== null && scanLines(input.existing).some((line) => line.crlf)
        ? "\r\n"
        : "\n";
  const separator =
    parsed.before.byteLength > 0 && parsed.before[parsed.before.byteLength - 1] !== 0x0a
      ? Buffer.from(eol, "utf8")
      : new Uint8Array(0);
  const renderedBlock = Buffer.from(
    [
      `# BEGIN T3-SKILLS ${input.environmentId}`,
      ...desiredRuleLines,
      `# END T3-SKILLS ${input.environmentId}`,
    ].join(eol) + eol,
    "utf8",
  );
  const nextBytes = concatBytes([parsed.before, separator, renderedBlock, parsed.after]);
  if (nextBytes.byteLength > SKILL_EXCLUDE_MAX_BYTES) {
    return { ok: false, reason: "too-large" };
  }
  return {
    ok: true,
    changed: true,
    nextBytes,
    blockPresent: true,
    blockDigest,
    managedLeaves,
  };
}

export function isReservedDirectorySlotPath(relativePath: string): boolean {
  return (
    !relativePath.includes("/") &&
    (relativePath.startsWith(".t3-skill-stage-") ||
      relativePath.startsWith(".t3-skill-quarantine-"))
  );
}

export function isCoveredBySkillExcludeRules(
  relativePath: string,
  managedLeaves: ReadonlySet<string>,
): boolean {
  const firstSlash = relativePath.indexOf("/");
  const top = firstSlash < 0 ? relativePath : relativePath.slice(0, firstSlash);
  if (top.startsWith(".t3-skill-stage-") || top.startsWith(".t3-skill-quarantine-")) {
    return true;
  }
  const neutralPrefix = `${SKILL_NEUTRAL_ROOT}/`;
  if (!relativePath.startsWith(neutralPrefix)) return false;
  const remainder = relativePath.slice(neutralPrefix.length);
  const leafSlash = remainder.indexOf("/");
  const leaf = leafSlash < 0 ? remainder : remainder.slice(0, leafSlash);
  return leaf.startsWith(".t3-skill-swap-") || managedLeaves.has(leaf);
}

export function expandCheckIgnorePaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const expanded: string[] = [];
  const add = (value: string) => {
    if (!seen.has(value)) {
      seen.add(value);
      expanded.push(value);
    }
  };
  for (const relativePath of paths) {
    const segments = relativePath.split("/");
    let prefix = "";
    for (const segment of segments) {
      prefix = prefix === "" ? segment : `${prefix}/${segment}`;
      add(prefix);
    }
    if (isReservedDirectorySlotPath(relativePath)) {
      add(`${relativePath}/SKILL.md`);
    }
  }
  return expanded;
}
