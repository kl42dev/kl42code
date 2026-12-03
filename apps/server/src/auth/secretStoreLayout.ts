// @effect-diagnostics nodeBuiltinImport:off - Pure Node read-only layout classifier shared with raw launchers before Effect/CLI initialization.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import type { SecretStoreFileIdentity } from "./secretStoreFiles.ts";
import {
  directoryBinding,
  directoryMeaning,
  fenceMeaning,
  FENCE_STAGE,
  hostKeyMeaning,
  isPrivateFile,
  markerTempMeaning,
  operationIdOf,
  recordTempMeaning,
  retirementState,
  transitionNamespace,
  V1_NEXT,
  V1_PREVIOUS,
  V2_NEXT,
  V2_PREVIOUS,
  type EntryFacts,
  type EntryStat,
} from "./secretStoreEntries.ts";
import {
  decideSecretStoreRecovery,
  type RecoveryDisk,
  type RecoveryPhase,
  type RecoveryRefusal,
} from "./secretStoreRecovery.ts";
import {
  isRecordBasename,
  KEY_DIRECTORY,
  KEY_FRAME_BYTES,
  KEY_NAME,
  KEY_TEMP_NAME,
  RECORD_HEADER_BYTES,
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
  expectedStat: EntryStat,
  maximum = MAX_LAYOUT_MARKER_BYTES,
  range: "whole" | "prefix" = "whole",
): Buffer | null | undefined => {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = NodeFS.openSync(markerPath, openFlags);
  } catch (cause) {
    return errnoCodeOf(cause) === "ENOENT" ? undefined : null;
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

function pathFacts(path: string): EntryFacts {
  const entry = probePath(path);
  if (entry.kind === "absent") return { kind: "absent" };
  if (entry.kind === "error") return { kind: "unreadable" };
  return { kind: entry.kind, stat: entry.stat, exactName: hasExactSpelling(path) };
}

const identityOf = (facts: EntryFacts): SecretStoreFileIdentity | undefined =>
  "stat" in facts && facts.exactName
    ? { device: facts.stat.dev.toString(), inode: facts.stat.ino.toString() }
    : undefined;

function readPrivateBytes(
  path: string,
  facts: EntryFacts,
  uid: bigint | undefined,
  maximum: number,
) {
  return isPrivateFile(facts, uid)
    ? (readVerifiedMarkerBytes(path, facts.stat, maximum) ?? null)
    : null;
}

function readKeyFacts(
  stateDir: string,
  uid: bigint | undefined,
  needsKey: boolean,
  expectedId: string | undefined,
  expectedFile: SecretStoreFileIdentity | undefined,
) {
  const directory = NodePath.join(NodePath.dirname(stateDir), KEY_DIRECTORY);
  if (directoryMeaning(pathFacts(directory), uid, "private").kind !== "directory") return undefined;
  const nextPath = NodePath.join(directory, KEY_TEMP_NAME);
  const next = pathFacts(nextPath);
  if (next.kind === "absent" && !needsKey) return undefined;
  const livePath = NodePath.join(directory, KEY_NAME);
  const live = pathFacts(livePath);
  const read = (path: string, facts: EntryFacts) =>
    isPrivateFile(facts, uid) || isPrivateFile(facts, uid, 2n)
      ? (readVerifiedMarkerBytes(path, facts.stat, KEY_FRAME_BYTES) ?? null)
      : null;
  const liveBytes = read(livePath, live);
  const nextBytes = read(nextPath, next);
  try {
    const meaning = hostKeyMeaning({
      live,
      liveBytes,
      next,
      nextBytes,
      uid,
      expectedId,
      expectedFile,
    });
    return { ...meaning, identity: meaning.id === undefined ? undefined : identityOf(live) };
  } finally {
    liveBytes?.fill(0);
    nextBytes?.fill(0);
  }
}

function observeRecordTemps(directory: string, keyId: string, uid: bigint) {
  let seen = false;
  for (const name of NodeFS.readdirSync(directory)) {
    if (isRecordBasename(name)) continue;
    const path = NodePath.join(directory, name);
    const facts = pathFacts(path);
    const bytes = isPrivateFile(facts, uid)
      ? readVerifiedMarkerBytes(path, facts.stat, RECORD_HEADER_BYTES, "prefix")
      : null;
    const disappeared =
      bytes === undefined ||
      ("stat" in facts && !facts.exactName && probePath(path).kind === "absent");
    const kind = recordTempMeaning(
      name,
      disappeared ? absentFacts : facts,
      bytes ?? null,
      uid,
      keyId,
    );
    if (kind === "foreign" || kind === "unreadable") return kind;
    if (kind === "owned") seen = true;
  }
  return seen ? "owned" : undefined;
}

const absentFacts = { kind: "absent" } as const;
const fenceBytes = Buffer.from(SECRET_STORE_FENCE);

export function classifySecretStoreLayout(stateDir: string): SecretStoreLayoutClassification {
  const resolvedDir = resolveStateDirectory(stateDir);
  if (resolvedDir.status !== "directory" && resolvedDir.status !== "absent")
    return { status: "unsafe_layout" };
  const directory = resolvedDir.status === "directory" ? resolvedDir.canonicalStateDir : stateDir;
  const path = (name: string) => NodePath.join(directory, name);
  const restore = probePath(path(RESTORE_JOURNAL_FILENAME));
  if (restore.kind === "error") return { status: "unsafe_layout" };
  if (restore.kind !== "absent") return classifyDecision("absent", { restoreJournal: "present" });

  const effectiveUid = process.geteuid?.();
  const uid = effectiveUid === undefined ? undefined : BigInt(effectiveUid);
  const markerFile = path(SECRET_STORE_LAYOUT_FILENAME);
  const marker = pathFacts(markerFile);
  const raw = readPrivateBytes(markerFile, marker, uid, MAX_LAYOUT_MARKER_BYTES);
  const journal = raw === null ? undefined : (decodeSecretStoreJournal(raw) ?? undefined);
  const phase = recoveryPhase(journal);
  const keyId = journal !== undefined && "keyId" in journal ? journal.keyId : undefined;
  const keyFile = journal !== undefined && "keyFile" in journal ? journal.keyFile : undefined;
  const nextFile = path(SECRET_STORE_LAYOUT_NEXT_FILENAME);
  const next = pathFacts(nextFile);
  const key = readKeyFacts(directory, uid, next.kind !== "absent", keyId, keyFile);
  const operationId = operationIdOf(journal);
  const rootPath = path(SECRET_STORE_PLAN_TRANSITION_DIR);
  const root = directoryMeaning(pathFacts(rootPath), uid, "private");
  const operationPath =
    root.kind === "directory" && operationId !== undefined
      ? NodePath.join(rootPath, operationId)
      : undefined;
  const operationFacts = operationPath === undefined ? absentFacts : pathFacts(operationPath);
  const operation = directoryMeaning(operationFacts, uid, "private");
  const member = (name: string) =>
    operationPath === undefined || operation.kind !== "directory"
      ? absentFacts
      : pathFacts(NodePath.join(operationPath, name));
  const v1Next = member(V1_NEXT);
  const v2Next = member(V2_NEXT);
  const v1Previous = member(V1_PREVIOUS);
  const v2Previous = member(V2_PREVIOUS);
  const fenceStage = member(FENCE_STAGE);
  const legacyPath = path(LEGACY_SECRETS_DIRNAME);
  const legacy = pathFacts(legacyPath);
  const fence = fenceMeaning(
    legacy,
    readPrivateBytes(legacyPath, legacy, uid, fenceBytes.length),
    uid,
    fenceBytes,
    false,
  );
  const sealedPath = path(V2_SECRETS_DIRNAME);
  const sealed = pathFacts(sealedPath);
  const sealedEntry = directoryMeaning(sealed, uid, "private");
  const obsolete = probePath(path(SECRET_STORE_TRANSITION_DIR));

  let namespace: RecoveryDisk["namespace"];
  let operationProof: RecoveryDisk["operationProof"];
  let recordTemp: RecoveryDisk["recordTemp"];
  try {
    const operationNames =
      operationPath !== undefined && operation.kind === "directory"
        ? NodeFS.readdirSync(operationPath)
        : [];
    operationProof = directoryBinding(
      operation.kind === "directory" ? identityOf(operationFacts) : undefined,
      journal !== undefined && "operationDir" in journal ? journal.operationDir : undefined,
      operationNames.length !== 0,
    );
    namespace = transitionNamespace({
      obsolete: obsolete.kind !== "absent",
      root,
      operationId,
      operation,
      rootNames: root.kind === "directory" ? NodeFS.readdirSync(rootPath) : [],
      operationNames,
    });
    if (
      phase === "v2" &&
      keyId !== undefined &&
      uid !== undefined &&
      sealedEntry.kind === "directory"
    ) {
      recordTemp = observeRecordTemps(sealedPath, keyId, uid);
    }
  } catch {
    return { status: "unsafe_layout", reason: "unreadable_image" };
  }
  const retirement = retirementState(journal);
  const disk: RecoveryDisk = {
    depth: "layout",
    legacy: legacy.kind === "directory" ? directoryMeaning(legacy, uid, "trusted") : fence,
    sealed: sealedEntry,
    v1Next: directoryMeaning(v1Next, uid, "private"),
    v2Next: directoryMeaning(v2Next, uid, "private"),
    v1Previous: directoryMeaning(v1Previous, uid, "trusted"),
    v2Previous: directoryMeaning(v2Previous, uid, "private"),
    fenceStage: fenceMeaning(
      fenceStage,
      operationPath === undefined
        ? null
        : readPrivateBytes(
            NodePath.join(operationPath, FENCE_STAGE),
            fenceStage,
            uid,
            fenceBytes.length,
          ),
      uid,
      fenceBytes,
      phase === "upgrade_commit",
    ),
    operation: operation.kind === "directory",
    ...(namespace === undefined ? {} : { namespace }),
    ...(operationProof === undefined ? {} : { operationProof }),
    ...(key === undefined || phase === "absent" || phase === "legacy" ? {} : { key: key.entry }),
    ...(key?.temp === undefined ? {} : { keyTemp: key.temp }),
    ...(recordTemp === undefined ? {} : { recordTemp }),
    ...(retirement === undefined ? {} : { retirement }),
    ...(marker.kind !== "absent" && journal === undefined ? { marker: "invalid" } : {}),
  };
  if (next.kind === "absent") return classifyDecision(phase, disk, keyId);
  const bytes = readPrivateBytes(nextFile, next, uid, MAX_LAYOUT_MARKER_BYTES);
  const action = decideSecretStoreRecovery(phase, disk);
  const markerTemp =
    bytes === null
      ? "foreign"
      : markerTempMeaning(bytes, {
          journal,
          action,
          keyId: key?.id,
          keyFile: key?.identity,
          operation: identityOf(operationFacts),
          legacy: identityOf(legacy),
          sealed: identityOf(sealed),
          v1Next: identityOf(v1Next),
          v2Next: identityOf(v2Next),
          fence: fence.kind === "fence" ? identityOf(legacy) : undefined,
          fenceStage: identityOf(fenceStage),
          retiree: identityOf(action === "retire-v1" ? v1Previous : v2Previous),
        }).kind;
  return classifyDecision(phase, { ...disk, markerTemp }, keyId);
}

function classifyDecision(
  phase: RecoveryPhase,
  disk: RecoveryDisk,
  keyId?: string,
): SecretStoreLayoutClassification {
  const decision = decideSecretStoreRecovery(phase, disk);
  if (typeof decision === "object") {
    return decision.refuse === "restore_journal"
      ? { status: "restore_journal" }
      : { status: "unsafe_layout", reason: decision.refuse };
  }
  if (decision === "legacy") return { status: "legacy" };
  if (decision === "v2")
    return {
      status: "v2",
      ...(keyId === undefined ? {} : { keyId }),
      ...(disk.recordTemp === "owned" ? { recordTemp: "owned" } : {}),
    };
  if (phase === "v2" || phase === "v2_cleanup") return { status: "v2_cleanup" };
  if (phase === "absent" || phase === "legacy" || phase === "legacy_cleanup")
    return { status: "legacy_cleanup" };
  return { status: "layout_recovery" };
}
