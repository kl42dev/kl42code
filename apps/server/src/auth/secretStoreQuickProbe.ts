// @effect-diagnostics nodeBuiltinImport:off - Probe an untouched legacy home before loading native filesystem support.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { readSmallServiceFile } from "../cloud/serviceFiles.ts";
import { directoryMeaning, isPrivateFile } from "./secretStoreEntries.ts";
import {
  LEGACY_SECRETS_DIRNAME,
  RESTORE_JOURNAL_FILENAME,
  RESTORE_JOURNAL_NEXT_FILENAME,
  SECRET_STORE_LAYOUT_FILENAME,
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  V2_SECRETS_DIRNAME,
} from "./secretStoreJournal.ts";
import { KEY_DIRECTORY, KEY_TEMP_NAME } from "./secretStoreTemp.ts";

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
  V2_SECRETS_DIRNAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
];
const settledLegacyMarker = '{"version":1,"phase":"legacy"}\n';

export function probeUntouchedSecretStore(
  stateDir: string,
  baseDir = NodePath.dirname(stateDir),
): "legacy" | "absent" | "restore_journal" | "unsafe_layout" | undefined {
  try {
    const state = NodeFS.lstatSync(stateDir, { bigint: true, throwIfNoEntry: false });
    if (
      state !== undefined &&
      !state.isDirectory() &&
      !(state.isSymbolicLink() && NodeFS.statSync(stateDir).isDirectory())
    )
      return "unsafe_layout";
    const entry = (name: string) =>
      NodeFS.lstatSync(NodePath.join(stateDir, name), { bigint: true, throwIfNoEntry: false });
    if (state !== undefined) {
      if (
        [RESTORE_JOURNAL_FILENAME, RESTORE_JOURNAL_NEXT_FILENAME].some(
          (name) => entry(name) !== undefined,
        )
      )
        return "restore_journal";
      if (conversionNames.some((name) => entry(name) !== undefined)) return undefined;
      const legacy = entry(LEGACY_SECRETS_DIRNAME);
      if (legacy !== undefined && !legacy.isDirectory()) return undefined;
      const marker = entry(SECRET_STORE_LAYOUT_FILENAME);
      if (marker !== undefined) {
        if (!marker.isFile() || marker.size !== BigInt(settledLegacyMarker.length))
          return undefined;
        try {
          if (!state.isDirectory() || stateDir !== NodePath.join(baseDir, "userdata"))
            return undefined;
          const base = NodeFS.lstatSync(baseDir, { bigint: true });
          if (
            !base.isDirectory() ||
            base.uid !== state.uid ||
            !NodeFS.readdirSync(baseDir).includes("userdata")
          )
            return undefined;
          const names = NodeFS.readdirSync(stateDir);
          if (
            !isPrivateFile(
              {
                kind: "file",
                exactName: names.includes(SECRET_STORE_LAYOUT_FILENAME),
                stat: marker,
              },
              state.uid,
            )
          )
            return undefined;
          if (
            legacy !== undefined &&
            directoryMeaning(
              {
                kind: "directory",
                exactName: names.includes(LEGACY_SECRETS_DIRNAME),
                stat: legacy,
              },
              state.uid,
              "trusted",
            ).kind !== "directory"
          )
            return undefined;
          if (
            readSmallServiceFile(
              NodePath.join(stateDir, SECRET_STORE_LAYOUT_FILENAME),
              settledLegacyMarker.length,
            ) !== settledLegacyMarker
          )
            return undefined;
        } catch {
          return undefined;
        }
      }
    }
    const nextKey = NodePath.join(baseDir, KEY_DIRECTORY, KEY_TEMP_NAME);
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
