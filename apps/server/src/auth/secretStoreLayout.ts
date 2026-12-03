// @effect-diagnostics nodeBuiltinImport:off - Probe an untouched legacy home before loading native filesystem support.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  LEGACY_SECRETS_DIRNAME,
  RESTORE_JOURNAL_FILENAME,
  SECRET_STORE_LAYOUT_FILENAME,
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  V2_SECRETS_DIRNAME,
} from "./secretStoreJournal.ts";
import { observeSecretStoreLayout } from "./secretStoreObserver.ts";
import type { RecoveryRefusal } from "./secretStoreRecovery.ts";
import { KEY_DIRECTORY, KEY_TEMP_NAME } from "./secretStoreTemp.ts";

export {
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  SECRET_STORE_FENCE,
  V2_SECRETS_DIRNAME,
  type RetirementProof,
  type StableSecretStoreJournal,
  type PrepareSecretStoreJournal,
  type CommitSecretStoreJournal,
  type CleanupSecretStoreJournal,
  type SecretStoreJournal,
} from "./secretStoreJournal.ts";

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

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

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
    canonicalStateDir = NodeFS.realpathSync.native(stateDir);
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

const conversionNames = [
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_TRANSITION_DIR,
  SECRET_STORE_LAYOUT_FILENAME,
  V2_SECRETS_DIRNAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
];

export function probeUntouchedSecretStore(
  stateDir: string,
): "legacy" | "absent" | "restore_journal" | "unsafe_layout" | undefined {
  try {
    const state = NodeFS.lstatSync(stateDir, { throwIfNoEntry: false });
    if (
      state !== undefined &&
      !state.isDirectory() &&
      !(state.isSymbolicLink() && NodeFS.statSync(stateDir).isDirectory())
    )
      return "unsafe_layout";
    const entry = (name: string) =>
      NodeFS.lstatSync(NodePath.join(stateDir, name), { throwIfNoEntry: false });
    if (state !== undefined) {
      if (entry(RESTORE_JOURNAL_FILENAME) !== undefined) return "restore_journal";
      if (conversionNames.some((name) => entry(name) !== undefined)) return undefined;
      const legacy = entry(LEGACY_SECRETS_DIRNAME);
      if (legacy !== undefined && !legacy.isDirectory()) return undefined;
    }
    const nextKey = NodePath.join(NodePath.dirname(stateDir), KEY_DIRECTORY, KEY_TEMP_NAME);
    try {
      if (NodeFS.lstatSync(nextKey, { throwIfNoEntry: false }) !== undefined) return undefined;
    } catch (cause) {
      if (errnoCodeOf(cause) !== "ENOTDIR") return undefined;
    }
    return state === undefined ? "absent" : "legacy";
  } catch {
    return "unsafe_layout";
  }
}

export function classifySecretStoreLayout(stateDir: string): SecretStoreLayoutClassification {
  const quick = probeUntouchedSecretStore(stateDir);
  return quick === undefined
    ? observeSecretStoreLayout({ stateDir, baseDir: NodePath.dirname(stateDir) })
    : { status: quick === "absent" ? "legacy" : quick };
}
