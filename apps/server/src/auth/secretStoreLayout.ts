// @effect-diagnostics nodeBuiltinImport:off - Pure Node read-only layout classifier shared with raw launchers before Effect/CLI initialization.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const RESTORE_JOURNAL_FILENAME = "environment-restore-journal.json";
const SECRET_STORE_LAYOUT_FILENAME = "secret-store-layout.json";
const SECRET_STORE_LAYOUT_NEXT_FILENAME = "secret-store-layout.json.next";
const SECRET_STORE_MIGRATE_DIRNAME = ".secret-migrate";
const LEGACY_SECRETS_DIRNAME = "secrets";
const V2_SECRETS_DIRNAME = "secrets-v2";

const MAX_LAYOUT_MARKER_BYTES = 4096;
const MAX_JSON_DEPTH = 16;

const TRANSITIONAL_PHASES: ReadonlySet<string> = new Set([
  "upgrade_prepare",
  "upgrade_commit",
  "downgrade_prepare",
  "downgrade_commit",
]);

export type SecretStoreLayoutStatus =
  | "legacy"
  | "restore_journal"
  | "layout_recovery"
  | "unsupported_layout"
  | "unsafe_layout";

export interface SecretStoreLayoutClassification {
  readonly status: SecretStoreLayoutStatus;
}

export type StateDirectoryProbeStatus = "absent" | "directory" | "not_directory" | "error";

export type ResolvedStateDirectory =
  | { readonly status: "absent" }
  | { readonly status: "directory"; readonly canonicalStateDir: string }
  | { readonly status: "not_directory" }
  | { readonly status: "error"; readonly cause: unknown };

type PathProbe =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly stat: NodeFS.BigIntStats }
  | { readonly kind: "directory"; readonly stat: NodeFS.BigIntStats }
  | { readonly kind: "other"; readonly stat: NodeFS.BigIntStats }
  | { readonly kind: "error"; readonly cause: unknown };

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const probePath = (targetPath: string): PathProbe => {
  try {
    const stat = NodeFS.lstatSync(targetPath, { bigint: true });
    if (stat.isSymbolicLink()) return { kind: "other", stat };
    if (stat.isFile()) return { kind: "file", stat };
    if (stat.isDirectory()) return { kind: "directory", stat };
    return { kind: "other", stat };
  } catch (cause) {
    if (errnoCodeOf(cause) === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "error", cause };
  }
};

/**
 * Canonicalize the state directory once and verify it resolves to a directory.
 * A symlink pointing to an existing directory is accepted; a dangling symlink
 * or non-directory reports `not_directory` (never `absent`).
 */
export function resolveStateDirectory(stateDir: string): ResolvedStateDirectory {
  try {
    NodeFS.lstatSync(stateDir, { bigint: true });
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT") return { status: "absent" };
    if (code === "ENOTDIR") return { status: "not_directory" };
    return { status: "error", cause };
  }

  let canonicalStateDir: string;
  try {
    canonicalStateDir = NodeFS.realpathSync(stateDir);
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return { status: "not_directory" };
    }
    return { status: "error", cause };
  }

  let stat: NodeFS.BigIntStats;
  try {
    stat = NodeFS.statSync(canonicalStateDir, { bigint: true });
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "not_directory" };
    return { status: "error", cause };
  }

  return stat.isDirectory()
    ? { status: "directory", canonicalStateDir }
    : { status: "not_directory" };
}

export function probeStateDirectoryStatus(stateDir: string): StateDirectoryProbeStatus {
  return resolveStateDirectory(stateDir).status;
}

type StrictJsonResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** Strict RFC 8259 parser rejecting duplicate object keys, depth overflow, and trailing garbage. */
function parseStrictJsonObject(text: string): Record<string, unknown> | null {
  let index = 0;
  const length = text.length;

  const skipWhitespace = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        index += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (): string | null => {
    if (text.charCodeAt(index) !== 0x22) return null;
    const start = index;
    index += 1;
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        try {
          return JSON.parse(text.slice(start, index)) as string;
        } catch {
          return null;
        }
      }
      if (code === 0x5c) {
        index += 2;
        if (index > length) return null;
        continue;
      }
      if (code < 0x20) return null;
      index += 1;
    }
    return null;
  };

  const parseNumber = (): StrictJsonResult => {
    const start = index;
    if (text.charCodeAt(index) === 0x2d) index += 1;
    if (index >= length) return { ok: false };
    const firstDigit = text.charCodeAt(index);
    if (firstDigit === 0x30) {
      index += 1;
    } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
      index += 1;
      while (index < length) {
        const c = text.charCodeAt(index);
        if (c >= 0x30 && c <= 0x39) index += 1;
        else break;
      }
    } else {
      return { ok: false };
    }
    if (index < length && text.charCodeAt(index) === 0x2e) {
      index += 1;
      const fracStart = index;
      while (index < length) {
        const c = text.charCodeAt(index);
        if (c >= 0x30 && c <= 0x39) index += 1;
        else break;
      }
      if (index === fracStart) return { ok: false };
    }
    if (index < length && (text.charCodeAt(index) === 0x65 || text.charCodeAt(index) === 0x45)) {
      index += 1;
      if (index < length && (text.charCodeAt(index) === 0x2b || text.charCodeAt(index) === 0x2d)) {
        index += 1;
      }
      const expStart = index;
      while (index < length) {
        const c = text.charCodeAt(index);
        if (c >= 0x30 && c <= 0x39) index += 1;
        else break;
      }
      if (index === expStart) return { ok: false };
    }
    const parsed = Number(text.slice(start, index));
    return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false };
  };

  const parseValue = (depth: number): StrictJsonResult => {
    if (depth > MAX_JSON_DEPTH) return { ok: false };
    skipWhitespace();
    if (index >= length) return { ok: false };
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      const value = parseString();
      return value === null ? { ok: false } : { ok: true, value };
    }
    if (code === 0x7b) {
      index += 1;
      skipWhitespace();
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const seen = new Set<string>();
      if (index < length && text.charCodeAt(index) === 0x7d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        skipWhitespace();
        const key = parseString();
        if (key === null || seen.has(key)) return { ok: false };
        seen.add(key);
        skipWhitespace();
        if (index >= length || text.charCodeAt(index) !== 0x3a) return { ok: false };
        index += 1;
        const entry = parseValue(depth + 1);
        if (!entry.ok) return { ok: false };
        Object.defineProperty(result, key, {
          value: entry.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipWhitespace();
        if (index >= length) return { ok: false };
        const next = text.charCodeAt(index);
        if (next === 0x7d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false };
        index += 1;
      }
      return { ok: false };
    }
    if (code === 0x5b) {
      index += 1;
      skipWhitespace();
      const result: unknown[] = [];
      if (index < length && text.charCodeAt(index) === 0x5d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        const entry = parseValue(depth + 1);
        if (!entry.ok) return { ok: false };
        result.push(entry.value);
        skipWhitespace();
        if (index >= length) return { ok: false };
        const next = text.charCodeAt(index);
        if (next === 0x5d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false };
        index += 1;
      }
      return { ok: false };
    }
    if (text.startsWith("true", index)) {
      index += 4;
      return { ok: true, value: true };
    }
    if (text.startsWith("false", index)) {
      index += 5;
      return { ok: true, value: false };
    }
    if (text.startsWith("null", index)) {
      index += 4;
      return { ok: true, value: null };
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      return parseNumber();
    }
    return { ok: false };
  };

  const root = parseValue(0);
  if (!root.ok) return null;
  skipWhitespace();
  if (index !== length) return null;
  if (typeof root.value !== "object" || root.value === null || Array.isArray(root.value)) {
    return null;
  }
  return root.value as Record<string, unknown>;
}

const readVerifiedMarkerBytes = (
  markerPath: string,
  expectedStat: NodeFS.BigIntStats,
): Buffer | null => {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = NodeFS.openSync(markerPath, openFlags);
  } catch {
    return null;
  }
  try {
    const fdStat = NodeFS.fstatSync(fd, { bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.dev !== expectedStat.dev ||
      fdStat.ino !== expectedStat.ino ||
      fdStat.size > BigInt(MAX_LAYOUT_MARKER_BYTES)
    ) {
      return null;
    }
    const buffer = Buffer.alloc(MAX_LAYOUT_MARKER_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_LAYOUT_MARKER_BYTES) return null;
    return buffer.subarray(0, offset);
  } catch {
    return null;
  } finally {
    try {
      NodeFS.closeSync(fd);
    } catch {
      // Ignore close error on read-only marker descriptor.
    }
  }
};

const hasOwn = (object: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key);

export function classifySecretStoreLayout(stateDir: string): SecretStoreLayoutClassification {
  const resolvedDir = resolveStateDirectory(stateDir);
  if (resolvedDir.status !== "directory") {
    return { status: "unsafe_layout" };
  }
  const canonicalStateDir = resolvedDir.canonicalStateDir;

  // Restore journal always takes precedence without parsing its contents.
  const restoreJournal = probePath(NodePath.join(canonicalStateDir, RESTORE_JOURNAL_FILENAME));
  if (restoreJournal.kind === "error") return { status: "unsafe_layout" };
  if (restoreJournal.kind !== "absent") return { status: "restore_journal" };

  // Transitional layout sibling files/directories yield layout_recovery.
  const layoutNext = probePath(NodePath.join(canonicalStateDir, SECRET_STORE_LAYOUT_NEXT_FILENAME));
  const migrateDir = probePath(NodePath.join(canonicalStateDir, SECRET_STORE_MIGRATE_DIRNAME));
  if (layoutNext.kind === "error" || migrateDir.kind === "error") {
    return { status: "unsafe_layout" };
  }
  if (layoutNext.kind !== "absent" || migrateDir.kind !== "absent") {
    return { status: "layout_recovery" };
  }

  const markerPath = NodePath.join(canonicalStateDir, SECRET_STORE_LAYOUT_FILENAME);
  const markerProbe = probePath(markerPath);
  if (markerProbe.kind === "error") return { status: "unsafe_layout" };

  const secretsProbe = probePath(NodePath.join(canonicalStateDir, LEGACY_SECRETS_DIRNAME));
  const secretsV2Probe = probePath(NodePath.join(canonicalStateDir, V2_SECRETS_DIRNAME));
  if (secretsProbe.kind === "error" || secretsV2Probe.kind === "error") {
    return { status: "unsafe_layout" };
  }

  if (markerProbe.kind === "absent") {
    const legacyShape =
      (secretsProbe.kind === "absent" || secretsProbe.kind === "directory") &&
      secretsV2Probe.kind === "absent";
    return { status: legacyShape ? "legacy" : "unsafe_layout" };
  }

  if (markerProbe.kind !== "file") {
    return { status: "unsafe_layout" };
  }

  const rawBytes = readVerifiedMarkerBytes(markerPath, markerProbe.stat);
  if (rawBytes === null) return { status: "unsafe_layout" };

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return { status: "unsafe_layout" };
  }

  const parsed = parseStrictJsonObject(text);
  if (parsed === null) return { status: "unsafe_layout" };

  if (parsed.version !== 1 || typeof parsed.phase !== "string") {
    return { status: "unsafe_layout" };
  }

  const phase = parsed.phase;
  if (TRANSITIONAL_PHASES.has(phase)) {
    return { status: "layout_recovery" };
  }

  const keys = Object.keys(parsed);
  if (phase === "legacy") {
    if (hasOwn(parsed, "cleanupOperationId")) {
      return keys.every(
        (key) => key === "version" || key === "phase" || key === "cleanupOperationId",
      )
        ? { status: "layout_recovery" }
        : { status: "unsafe_layout" };
    }
    if (keys.length !== 2) {
      return { status: "unsafe_layout" };
    }
    const legacyShape =
      (secretsProbe.kind === "absent" || secretsProbe.kind === "directory") &&
      secretsV2Probe.kind === "absent";
    return { status: legacyShape ? "legacy" : "unsafe_layout" };
  }

  if (phase === "v2") {
    if (hasOwn(parsed, "cleanupOperationId")) {
      return { status: "layout_recovery" };
    }
    const coherentV2Shape = secretsProbe.kind === "file" && secretsV2Probe.kind === "directory";
    return { status: coherentV2Shape ? "unsupported_layout" : "unsafe_layout" };
  }

  return { status: "unsafe_layout" };
}
