// @effect-diagnostics nodeBuiltinImport:off - Pure Node read-only layout classifier shared with raw launchers before Effect/CLI initialization.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import type { SecretStoreFileIdentity } from "./secretStoreFiles.ts";
import type { RecoveryPhase, RecoveryRefusal } from "./secretStoreRecovery.ts";
import {
  isRecordBasename,
  KEY_DIRECTORY,
  KEY_FRAME_BYTES,
  KEY_NAME,
  keyIdFromFrame,
  matchesFirstPrepareWrite,
  matchesRecordWrite,
  ownsSecretStoreTemp,
  RECORD_HEADER_BYTES,
  RECORD_TEMP_NAME,
} from "./secretStoreTemp.ts";

export const RESTORE_JOURNAL_FILENAME = "environment-restore-journal.json";
export const SECRET_STORE_LAYOUT_FILENAME = "secret-store-layout.json";
export const SECRET_STORE_LAYOUT_NEXT_FILENAME = "secret-store-layout.json.next";
export const SECRET_STORE_TRANSITION_DIR = ".secret-migrate";
export const SECRET_STORE_PLAN_TRANSITION_DIR = ".secret-store-transition";
export const SECRET_STORE_FENCE = "t3-secret-store-v2\n";
export const LEGACY_SECRETS_DIRNAME = "secrets";
export const V2_SECRETS_DIRNAME = "secrets-v2";

export const MAX_LAYOUT_MARKER_BYTES = 4096;
const MARKER_TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const TRANSITIONAL_PHASES: ReadonlySet<string> = new Set([
  "upgrade_prepare",
  "upgrade_commit",
  "downgrade_prepare",
  "downgrade_commit",
]);

export type SecretStoreLayoutStatus =
  | "legacy"
  | "v2"
  | "legacy_cleanup"
  | "v2_cleanup"
  | "restore_journal"
  | "layout_recovery"
  | "unsupported_layout"
  | "unsafe_layout";

export interface SecretStoreLayoutClassification {
  readonly status: SecretStoreLayoutStatus;
  readonly keyId?: string;
  readonly reason?: RecoveryRefusal;
  readonly recordTemp?: "owned";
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
  maximum = MAX_LAYOUT_MARKER_BYTES,
  range: "whole" | "prefix" = "whole",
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
      fdStat.mode !== expectedStat.mode ||
      fdStat.uid !== expectedStat.uid ||
      fdStat.nlink !== expectedStat.nlink ||
      (range === "whole" && fdStat.size > BigInt(maximum))
    ) {
      return null;
    }
    const buffer = Buffer.alloc(range === "whole" ? maximum + 1 : maximum);
    let offset = 0;
    while (offset < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > maximum) return null;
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
  Object.hasOwn(object, key);

type PreparePhase = "upgrade_prepare" | "downgrade_prepare";
type CommitPhase = "upgrade_commit" | "downgrade_commit";

export interface RetirementProof {
  readonly directory: SecretStoreFileIdentity;
  readonly digest: string;
  readonly nextDigest?: string;
}

export type StableSecretStoreJournal =
  | { readonly version: 1; readonly phase: "legacy" }
  | { readonly version: 1; readonly phase: "v2"; readonly keyId: string };

type TransitionFields = {
  readonly version: 1;
  readonly operationId: string;
  readonly keyId: string;
  readonly previousBuild?: string;
};

type ImageProof = {
  readonly keyFile: SecretStoreFileIdentity;
  readonly sourceDir: SecretStoreFileIdentity;
  readonly candidateDir: SecretStoreFileIdentity;
  readonly operationDir: SecretStoreFileIdentity;
};

export type PrepareSecretStoreJournal = TransitionFields & {
  readonly phase: PreparePhase;
  readonly operationDir?: SecretStoreFileIdentity;
  readonly candidateDir?: SecretStoreFileIdentity;
  readonly retirement?: RetirementProof;
};

export type CommitSecretStoreJournal = TransitionFields &
  ImageProof & {
    readonly phase: CommitPhase;
    readonly manifestDigest: string;
    readonly fenceFile?: SecretStoreFileIdentity;
  };

export type CleanupSecretStoreJournal = ImageProof & {
  readonly version: 1;
  readonly phase: "legacy" | "v2";
  readonly keyId: string;
  readonly cleanupOperationId: string;
  readonly cleanupManifestDigest: string;
  readonly fenceFile: SecretStoreFileIdentity;
  readonly retirement?: RetirementProof;
};

export type SecretStoreJournal =
  | StableSecretStoreJournal
  | PrepareSecretStoreJournal
  | CommitSecretStoreJournal
  | CleanupSecretStoreJournal;

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
const BUILD = /^[0-9][a-zA-Z0-9.+-]{0,127}$/;
const matches = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fields = (
  value: Record<string, unknown>,
  required: ReadonlyArray<string>,
  optional: ReadonlyArray<string> = [],
) =>
  required.every((key) => hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const identity = (value: unknown) =>
  object(value) &&
  fields(value, ["device", "inode"]) &&
  matches(value.device, DECIMAL) &&
  matches(value.inode, DECIMAL);
const retirement = (value: unknown) =>
  object(value) &&
  fields(value, ["directory", "digest"], ["nextDigest"]) &&
  identity(value.directory) &&
  matches(value.digest, DIGEST) &&
  (!hasOwn(value, "nextDigest") || matches(value.nextDigest, DIGEST));
const imageProofFields = ["keyFile", "sourceDir", "candidateDir", "operationDir"];
const hasValidImageProof = (value: Record<string, unknown>) =>
  imageProofFields.every((name) => identity(value[name]));

export function decodeSecretStoreJournal(bytes: Buffer): SecretStoreJournal | null {
  const value = parseLayoutMarkerObject(bytes);
  if (value === null || value.version !== 1) return null;
  const header = ["version", "phase"];
  if (value.phase === "legacy" && fields(value, header)) return { version: 1, phase: "legacy" };
  if (bytes.at(-1) !== 10 || !matches(value.keyId, UUID)) return null;
  if (value.phase === "v2" && fields(value, [...header, "keyId"])) {
    return value as unknown as StableSecretStoreJournal;
  }
  if (value.phase === "legacy" || value.phase === "v2") {
    if (
      !fields(
        value,
        [
          ...header,
          "keyId",
          "cleanupOperationId",
          "cleanupManifestDigest",
          "fenceFile",
          ...imageProofFields,
        ],
        ["retirement"],
      ) ||
      !matches(value.cleanupOperationId, UUID) ||
      !matches(value.cleanupManifestDigest, DIGEST) ||
      !hasValidImageProof(value) ||
      !identity(value.fenceFile) ||
      (hasOwn(value, "retirement") && !retirement(value.retirement))
    )
      return null;
    return value as unknown as CleanupSecretStoreJournal;
  }
  const transition = [...header, "keyId", "operationId"];
  if (
    !matches(value.operationId, UUID) ||
    (hasOwn(value, "previousBuild") && !matches(value.previousBuild, BUILD))
  ) {
    return null;
  }
  if (value.phase === "upgrade_prepare" || value.phase === "downgrade_prepare") {
    if (
      !fields(value, transition, ["previousBuild", "operationDir", "candidateDir", "retirement"]) ||
      (hasOwn(value, "operationDir") && !identity(value.operationDir)) ||
      (hasOwn(value, "candidateDir") &&
        (!identity(value.candidateDir) || !identity(value.operationDir))) ||
      (hasOwn(value, "retirement") &&
        (!retirement(value.retirement) || !identity(value.candidateDir)))
    )
      return null;
    return value as unknown as PrepareSecretStoreJournal;
  }
  if (value.phase === "upgrade_commit" || value.phase === "downgrade_commit") {
    const fence = value.phase === "downgrade_commit" ? ["fenceFile"] : [];
    if (
      !fields(
        value,
        [...transition, ...imageProofFields, "manifestDigest", ...fence],
        ["previousBuild"],
      ) ||
      !hasValidImageProof(value) ||
      !matches(value.manifestDigest, DIGEST) ||
      (fence.length > 0 && !identity(value.fenceFile))
    )
      return null;
    return value as unknown as CommitSecretStoreJournal;
  }
  return null;
}

export function recoveryPhase(journal: SecretStoreJournal | undefined): RecoveryPhase {
  if (journal === undefined) return "absent";
  if ("cleanupOperationId" in journal)
    return journal.phase === "v2" ? "v2_cleanup" : "legacy_cleanup";
  return journal.phase;
}

function hasExactSpelling(path: string) {
  try {
    return NodeFS.realpathSync.native(path) === path;
  } catch {
    return false;
  }
}

function keyIdForFirstMarker(stateDir: string, uid: bigint | undefined) {
  const directory = NodePath.join(NodePath.dirname(stateDir), KEY_DIRECTORY);
  const parent = probePath(directory);
  if (
    parent.kind !== "directory" ||
    parent.stat.uid !== uid ||
    (parent.stat.mode & 0o7777n) !== 0o700n ||
    !hasExactSpelling(directory)
  )
    return undefined;
  const keyPath = NodePath.join(directory, KEY_NAME);
  const entry = probePath(keyPath);
  let id: string | undefined;
  if (entry.kind === "file" && hasExactSpelling(keyPath)) {
    ownsSecretStoreTemp(KEY_NAME, KEY_NAME, entry.stat, uid, () => {
      const bytes = readVerifiedMarkerBytes(keyPath, entry.stat, KEY_FRAME_BYTES);
      if (bytes === null) return false;
      try {
        id = keyIdFromFrame(bytes);
        return id !== undefined;
      } finally {
        bytes.fill(0);
      }
    });
  }
  return id;
}

function observeRecordTemps(directory: string, keyId: string, uid: bigint | undefined) {
  let seen = false;
  for (const name of NodeFS.readdirSync(directory)) {
    if (isRecordBasename(name)) continue;
    const path = NodePath.join(directory, name);
    const entry = probePath(path);
    if (entry.kind === "absent") continue;
    if (
      entry.kind !== "file" ||
      !ownsSecretStoreTemp(name, RECORD_TEMP_NAME, entry.stat, uid, () => {
        const bytes = readVerifiedMarkerBytes(path, entry.stat, RECORD_HEADER_BYTES, "prefix");
        return bytes !== null && matchesRecordWrite(bytes, entry.stat.size, keyId);
      })
    )
      return "foreign";
    seen = true;
  }
  return seen ? "owned" : undefined;
}

export function classifySecretStoreLayout(stateDir: string): SecretStoreLayoutClassification {
  const resolvedDir = resolveStateDirectory(stateDir);
  if (resolvedDir.status !== "directory") return { status: "unsafe_layout" };
  const canonicalStateDir = resolvedDir.canonicalStateDir;

  const restoreJournal = probePath(NodePath.join(canonicalStateDir, RESTORE_JOURNAL_FILENAME));
  if (restoreJournal.kind === "error") return { status: "unsafe_layout" };
  if (restoreJournal.kind !== "absent") return { status: "restore_journal" };

  const nextPath = NodePath.join(canonicalStateDir, SECRET_STORE_LAYOUT_NEXT_FILENAME);
  const layoutNext = probePath(nextPath);
  const migrateDir = probePath(NodePath.join(canonicalStateDir, SECRET_STORE_TRANSITION_DIR));
  const transitionDir = probePath(
    NodePath.join(canonicalStateDir, SECRET_STORE_PLAN_TRANSITION_DIR),
  );
  if ([layoutNext, migrateDir, transitionDir].some((entry) => entry.kind === "error")) {
    return { status: "unsafe_layout" };
  }
  if (migrateDir.kind !== "absent") return { status: "layout_recovery" };

  const markerPath = NodePath.join(canonicalStateDir, SECRET_STORE_LAYOUT_FILENAME);
  const marker = probePath(markerPath);
  const legacy = probePath(NodePath.join(canonicalStateDir, LEGACY_SECRETS_DIRNAME));
  const sealed = probePath(NodePath.join(canonicalStateDir, V2_SECRETS_DIRNAME));
  if ([marker, legacy, sealed].some((entry) => entry.kind === "error")) {
    return { status: "unsafe_layout" };
  }
  const currentUid = process.geteuid?.();
  const uid = currentUid === undefined ? undefined : BigInt(currentUid);
  const ownedMarker =
    marker.kind === "file" &&
    marker.stat.nlink === 1n &&
    (uid === undefined || marker.stat.uid === uid) &&
    (marker.stat.mode & 0o022n) === 0n;
  const raw = ownedMarker ? readVerifiedMarkerBytes(markerPath, marker.stat) : null;
  const journal = raw === null ? null : decodeSecretStoreJournal(raw);
  if (journal !== null && "cleanupOperationId" in journal) {
    if (!ownedMarker || (marker.stat.mode & 0o7777n) !== 0o600n || !hasExactSpelling(markerPath)) {
      return { status: "unsafe_layout" };
    }
    return { status: journal.phase === "v2" ? "v2_cleanup" : "legacy_cleanup" };
  }
  const isLegacy = marker.kind === "absent" || journal?.phase === "legacy";
  const ownedNext =
    layoutNext.kind === "file" &&
    (isLegacy || journal?.phase === "v2") &&
    hasExactSpelling(nextPath) &&
    ownsSecretStoreTemp(
      SECRET_STORE_LAYOUT_NEXT_FILENAME,
      SECRET_STORE_LAYOUT_NEXT_FILENAME,
      layoutNext.stat,
      uid,
      () => {
        const bytes = readVerifiedMarkerBytes(nextPath, layoutNext.stat);
        return (
          bytes !== null &&
          matchesFirstPrepareWrite(
            bytes,
            isLegacy ? "upgrade_prepare" : "downgrade_prepare",
            isLegacy ? keyIdForFirstMarker(canonicalStateDir, uid) : journal?.keyId,
          )
        );
      },
    );
  if ((layoutNext.kind !== "absent" && !ownedNext) || transitionDir.kind !== "absent")
    return { status: "layout_recovery" };
  const legacyShape =
    (legacy.kind === "absent" || legacy.kind === "directory") && sealed.kind === "absent";
  if (isLegacy) {
    return { status: legacyShape ? (ownedNext ? "legacy_cleanup" : "legacy") : "unsafe_layout" };
  }

  const parsed = raw === null ? null : parseLayoutMarkerObject(raw);
  if (parsed?.version !== 1 || typeof parsed.phase !== "string") return { status: "unsafe_layout" };
  if (TRANSITIONAL_PHASES.has(parsed.phase) || hasOwn(parsed, "cleanupOperationId")) {
    return { status: "layout_recovery" };
  }
  if (parsed.phase !== "v2" || legacy.kind !== "file" || sealed.kind !== "directory") {
    return { status: "unsafe_layout" };
  }
  if (journal?.phase !== "v2") return { status: "unsupported_layout" };
  const expectedFence = Buffer.from(SECRET_STORE_FENCE);
  const fence = readVerifiedMarkerBytes(
    NodePath.join(canonicalStateDir, LEGACY_SECRETS_DIRNAME),
    legacy.stat,
    expectedFence.length,
  );
  const sealedPath = NodePath.join(canonicalStateDir, V2_SECRETS_DIRNAME);
  const valid =
    uid !== undefined &&
    ownedMarker &&
    (marker.stat.mode & 0o7777n) === 0o600n &&
    hasExactSpelling(markerPath) &&
    hasExactSpelling(NodePath.join(canonicalStateDir, LEGACY_SECRETS_DIRNAME)) &&
    hasExactSpelling(sealedPath) &&
    legacy.stat.uid === uid &&
    (legacy.stat.mode & 0o7777n) === 0o600n &&
    legacy.stat.nlink === 1n &&
    sealed.stat.uid === uid &&
    (sealed.stat.mode & 0o7777n) === 0o700n &&
    fence?.equals(expectedFence);
  if (!valid) return { status: "unsafe_layout", keyId: journal.keyId };
  try {
    const recordTemp = observeRecordTemps(sealedPath, journal.keyId, uid);
    if (recordTemp === "foreign") return { status: "unsafe_layout", reason: "unexpected_artifact" };
    return {
      status: ownedNext ? "v2_cleanup" : "v2",
      keyId: journal.keyId,
      ...(recordTemp === undefined ? {} : { recordTemp }),
    };
  } catch {
    return { status: "unsafe_layout", reason: "unreadable_image" };
  }
}
