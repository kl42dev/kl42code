// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import {
  classifyRecordedMigrationHistory,
  migrationManifest,
  type MigrationLedgerRow,
} from "./Migrations.ts";

export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
const knownMigrationNames: ReadonlyMap<number, string> = new Map(migrationManifest);

export const knownMigrationName = (id: number): string | undefined => knownMigrationNames.get(id);

// SQLITE_CORRUPT (11) and SQLITE_NOTADB (26); node:sqlite reports extended codes.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedSqliteCause = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  if ("errcode" in cause && typeof cause.errcode === "number") {
    return DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff);
  }
  return false;
};

export type ResolvedDatabasePath =
  | { readonly status: "missing" }
  | { readonly status: "file"; readonly canonicalPath: string }
  | { readonly status: "unreadable"; readonly cause: unknown };

/**
 * Canonicalize a database path once and verify the target is a regular file.
 * Follows valid symlinks; dangling symlinks and non-files report `unreadable`, never `missing`.
 */
export function resolveCanonicalDatabasePath(databasePath: string): ResolvedDatabasePath {
  try {
    NodeFS.lstatSync(databasePath);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "unreadable", cause };
  }

  let canonicalPath: string;
  try {
    canonicalPath = NodeFS.realpathSync(databasePath);
  } catch (cause) {
    return { status: "unreadable", cause };
  }

  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(canonicalPath);
  } catch (cause) {
    return { status: "unreadable", cause };
  }

  if (!stat.isFile()) {
    return {
      status: "unreadable",
      cause: new Error(`Database path ${databasePath} is not a regular file.`),
    };
  }
  return { status: "file", canonicalPath };
}

export type DatabaseReadOnlyInspection =
  | { readonly status: "missing" }
  | { readonly status: "current_wal"; readonly canonicalPath: string }
  | { readonly status: "pending" }
  | { readonly status: "non_wal"; readonly journalMode: string }
  | { readonly status: "incompatible"; readonly message: string }
  | { readonly status: "damaged"; readonly cause: unknown }
  | { readonly status: "unreadable"; readonly cause: unknown };

/**
 * Read-only database readiness inspection: existence, corruption/readability,
 * PRAGMA journal_mode, and recorded migration ledger classification.
 */
export function inspectDatabaseReadOnly(databasePath: string): DatabaseReadOnlyInspection {
  const resolved = resolveCanonicalDatabasePath(databasePath);
  if (resolved.status !== "file") {
    return resolved;
  }

  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(resolved.canonicalPath, { readOnly: true });
  } catch (cause) {
    return isDamagedSqliteCause(cause)
      ? { status: "damaged", cause }
      : { status: "unreadable", cause };
  }

  try {
    const modeRow = db.prepare("PRAGMA journal_mode").get() as
      | { readonly journal_mode?: unknown }
      | undefined;
    const journalMode =
      typeof modeRow?.journal_mode === "string" ? modeRow.journal_mode.toLowerCase() : "";

    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    const recorded: ReadonlyArray<MigrationLedgerRow> =
      hasTable === undefined
        ? []
        : db
            .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
            .all()
            .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));

    const history = classifyRecordedMigrationHistory(recorded);
    if (history.status === "incompatible") {
      return { status: "incompatible", message: history.message };
    }
    if (history.status === "pending") {
      return { status: "pending" };
    }
    if (journalMode !== "wal") {
      return { status: "non_wal", journalMode };
    }
    return { status: "current_wal", canonicalPath: resolved.canonicalPath };
  } catch (cause) {
    return isDamagedSqliteCause(cause)
      ? { status: "damaged", cause }
      : { status: "unreadable", cause };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

/** Migrations the database records, read-only. A missing or new database records none; one that
 * exists but cannot be read is null, since its history is unknown. */
export function recordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | null {
  const resolved = resolveCanonicalDatabasePath(databasePath);
  if (resolved.status === "missing") return [];
  if (resolved.status === "unreadable") return null;

  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(resolved.canonicalPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (hasTable === undefined) return [];
    return db
      .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}
