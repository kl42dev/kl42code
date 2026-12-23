import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import type { SecretStoreFileIdentity } from "./secretStoreFiles.ts";
import type { RecoveryPhase } from "./secretStoreRecovery.ts";

export const RESTORE_JOURNAL_FILENAME = "environment-restore-journal.json";
export const RESTORE_JOURNAL_NEXT_FILENAME = "environment-restore-journal.json.next";
export const SECRET_STORE_LAYOUT_FILENAME = "secret-store-layout.json";
export const SECRET_STORE_LAYOUT_NEXT_FILENAME = "secret-store-layout.json.next";
export const SECRET_STORE_TRANSITION_DIR = ".secret-migrate";
export const SECRET_STORE_PLAN_TRANSITION_DIR = ".secret-store-transition";
export const SECRET_STORE_FENCE = "t3-secret-store-v2\n";
export const LEGACY_SECRETS_DIRNAME = "secrets";
export const V2_SECRETS_DIRNAME = "secrets-v2";

export const MAX_LAYOUT_MARKER_BYTES = 4096;
const MARKER_TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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
