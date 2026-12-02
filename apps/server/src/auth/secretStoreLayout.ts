// @effect-diagnostics nodeBuiltinImport:off - Pure Node read-only layout classifier shared with raw launchers before Effect/CLI initialization.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

const RESTORE_JOURNAL_FILENAME = "environment-restore-journal.json";
const SECRET_STORE_LAYOUT_FILENAME = "secret-store-layout.json";
const SECRET_STORE_LAYOUT_NEXT_FILENAME = "secret-store-layout.json.next";
export const SECRET_STORE_TRANSITION_DIR = ".secret-migrate";
const LEGACY_SECRETS_DIRNAME = "secrets";
const V2_SECRETS_DIRNAME = "secrets-v2";

const MAX_LAYOUT_MARKER_BYTES = 4096;
const MARKER_TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

/**
 * Permitted layout marker input: regular non-symlink file <= 4096 bytes, valid UTF-8 with no
 * leading BOM, containing a single RFC 8259 JSON object decoded by `parseUnambiguousJson`
 * (distinct object keys, <= 32 nesting levels, no trailing non-whitespace).
 */
const parseLayoutMarkerObject = (rawBytes: Buffer): Record<string, unknown> | null => {
  let text: string;
  try {
    text = MARKER_TEXT_DECODER.decode(rawBytes);
  } catch {
    return null;
  }
  const decoded = parseUnambiguousJson(text);
  if (
    !decoded.ok ||
    typeof decoded.value !== "object" ||
    decoded.value === null ||
    Array.isArray(decoded.value)
  ) {
    return null;
  }
  return decoded.value as Record<string, unknown>;
};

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
  const migrateDir = probePath(NodePath.join(canonicalStateDir, SECRET_STORE_TRANSITION_DIR));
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

  const parsed = parseLayoutMarkerObject(rawBytes);
  if (parsed === null) return { status: "unsafe_layout" };

  if (parsed.version !== 1 || typeof parsed.phase !== "string") {
    return { status: "unsafe_layout" };
  }

  // Precedence for v1 markers: transitional phases or any legacy/v2 marker with `cleanupOperationId`
  // yield `layout_recovery` (without decoding L4 fields); settled legacy requires exact `{version,phase}`
  // plus legacy paths; settled v2 requires coherent v2 paths (`unsupported_layout`); else `unsafe_layout`.
  const phase = parsed.phase;
  if (TRANSITIONAL_PHASES.has(phase)) {
    return { status: "layout_recovery" };
  }

  if (phase === "legacy" || phase === "v2") {
    if (hasOwn(parsed, "cleanupOperationId")) {
      return { status: "layout_recovery" };
    }
  }

  if (phase === "legacy") {
    if (Object.keys(parsed).length !== 2) {
      return { status: "unsafe_layout" };
    }
    const legacyShape =
      (secretsProbe.kind === "absent" || secretsProbe.kind === "directory") &&
      secretsV2Probe.kind === "absent";
    return { status: legacyShape ? "legacy" : "unsafe_layout" };
  }

  if (phase === "v2") {
    const coherentV2Shape = secretsProbe.kind === "file" && secretsV2Probe.kind === "directory";
    return { status: coherentV2Shape ? "unsupported_layout" : "unsafe_layout" };
  }

  return { status: "unsafe_layout" };
}
