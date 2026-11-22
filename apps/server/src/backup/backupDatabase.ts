import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { snapshotSqlite } from "../persistence/sqliteSnapshot.ts";
import { BACKUP_SQLITE_SIDECARS } from "./backupLayout.ts";

export class BackupDatabaseError extends Schema.TaggedError<
  BackupDatabaseError,
  { readonly brand: unique symbol }
>()("BackupDatabaseError", {
  reason: Schema.Literals(["snapshot", "database", "migration"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "snapshot":
        return "Could not snapshot the T3 database. Check that it exists and can be read.";
      case "database":
        return "The backup database failed its SQLite integrity or migration history check.";
      case "migration":
        return "Could not migrate or rebuild search in the backup database.";
    }
  }
}

const isBackupDatabaseError = Schema.is(BackupDatabaseError);

const quickCheck = Effect.fn("BackupDatabase.quickCheck")(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly quick_check: string }>`PRAGMA quick_check`;
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    return yield* new BackupDatabaseError({ reason: "database" });
  }
});

export const inspectBackupDatabase = Effect.fn("BackupDatabase.inspect")(function* (
  dbPath: string,
) {
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
    if (journal?.journal_mode !== "delete")
      return yield* new BackupDatabaseError({ reason: "database" });
    yield* quickCheck(sql);
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.mapError((cause) =>
      isBackupDatabaseError(cause) ? cause : new BackupDatabaseError({ reason: "database", cause }),
    ),
  );

  const migrations = yield* Effect.sync(() => recordedMigrations(dbPath));
  if (
    migrations === null ||
    migrations.some(
      ({ id }, index) => !Number.isSafeInteger(id) || id <= (migrations[index - 1]?.id ?? 0),
    )
  ) {
    return yield* new BackupDatabaseError({ reason: "database" });
  }
  return { migrations, maxMigrationId: migrations.at(-1)?.id ?? 0 };
});

export const snapshotBackupDatabase = Effect.fn("BackupDatabase.snapshot")(function* (
  sourcePath: string,
  snapshotPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFile(snapshotPath, new Uint8Array(), { flag: "wx", mode: 0o600 });
  yield* snapshotSqlite(sourcePath, snapshotPath).pipe(
    Effect.mapError((cause) => new BackupDatabaseError({ reason: "snapshot", cause })),
  );
  return yield* inspectBackupDatabase(snapshotPath);
});

export const prepareBackupDatabase = Effect.fn("BackupDatabase.prepare")(function* (
  dbPath: string,
) {
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode = WAL`;
    if (journal?.journal_mode !== "wal")
      return yield* new BackupDatabaseError({ reason: "migration" });
    yield* runMigrations();
    yield* rebuildMessageSearch(sql);
    yield* quickCheck(sql);
    const [checkpoint] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
    if (checkpoint?.busy !== 0) return yield* new BackupDatabaseError({ reason: "migration" });
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.mapError((cause) =>
      isBackupDatabaseError(cause)
        ? cause
        : new BackupDatabaseError({ reason: "migration", cause }),
    ),
  );
  const fs = yield* FileSystem.FileSystem;
  for (const suffix of BACKUP_SQLITE_SIDECARS) yield* fs.remove(dbPath + suffix, { force: true });
  yield* fs.chmod(dbPath, 0o600);
});
