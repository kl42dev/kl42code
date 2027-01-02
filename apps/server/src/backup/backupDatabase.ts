// @effect-diagnostics nodeBuiltinImport:off -- Hold and sync the native SQLite image descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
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

const resetDatabaseIdentity = Effect.fn("BackupDatabase.resetIdentity")(function* (
  sql: SqlClient.SqlClient,
) {
  const random = yield* SecureRandom.SecureRandom;
  yield* sql`PRAGMA secure_delete = ON`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM auth_sessions`;
      yield* sql`DELETE FROM auth_pairing_links`;
      yield* sql`DELETE FROM auth_connect_devices`;
      yield* sql`DELETE FROM auth_team_host_replay_uses`;
      yield* sql`DELETE FROM auth_team_host_links`;
      yield* sql`DELETE FROM auth_team_host_enrollments`;
      yield* sql`DELETE FROM auth_personal_host_replay_uses`;
      yield* sql`DELETE FROM auth_personal_host_enrollments`;
      yield* sql`DELETE FROM peer_environment_links`;
      // The original host still sends these events; two hosts must not.
      yield* sql`UPDATE outbound_webhooks SET enabled = 0, disabled_reason = 'restored'`;
      yield* sql`DELETE FROM outbound_webhook_deliveries WHERE state = 'pending'`;
      yield* sql`DELETE FROM orchestration_event_spine`;
      // The original host still wakes these threads; a copy that did too would repeat their work.
      yield* sql`DELETE FROM thread_event_subscriptions`;
      yield* sql`
        UPDATE thread_pings SET delivered_at = updated_at, digest_id = NULL
        WHERE status = 'open' AND delivered_at IS NULL
      `;
      const hooks = yield* sql<{ readonly task_id: string }>`
        SELECT task_id FROM scheduled_tasks WHERE webhook_token IS NOT NULL
      `;
      for (const { task_id } of hooks) {
        const token = Base64Url.encode(yield* random.randomBytes(32));
        yield* sql`UPDATE scheduled_tasks SET webhook_token = ${token} WHERE task_id = ${task_id}`;
      }
    }),
  );
});

export const prepareBackupDatabase = Effect.fn("BackupDatabase.prepare")(function* (
  dbPath: string,
  newIdentity: boolean,
) {
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode = WAL`;
    if (journal?.journal_mode !== "wal")
      return yield* new BackupDatabaseError({ reason: "migration" });
    yield* runMigrations();
    if (newIdentity) yield* resetDatabaseIdentity(sql);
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

export interface PreparedDatabaseProof {
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly mtimeNs?: string;
}

const preparedDatabaseSlots = (dbPath: string) => {
  const legacy = NodePath.join(NodePath.dirname(dbPath), "state.sqlite");
  const sidecars = BACKUP_SQLITE_SIDECARS.flatMap((suffix) => [dbPath + suffix, legacy + suffix]);
  return [legacy, ...sidecars];
};

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
const openPreparedDatabase = (dbPath: string) =>
  NodeFSP.open(dbPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
const databaseFailure = (cause: unknown) =>
  isBackupDatabaseError(cause) ? cause : new BackupDatabaseError({ reason: "database", cause });

export const prepareAndProveBackupDatabase = Effect.fn("BackupDatabase.prepareAndProve")(function* (
  dbPath: string,
  newIdentity: boolean,
) {
  yield* prepareBackupDatabase(dbPath, newIdentity);
  return yield* Effect.tryPromise({
    try: async (): Promise<PreparedDatabaseProof> => {
      await using db = await openPreparedDatabase(dbPath);
      await using parent = await NodeFSP.open(NodePath.dirname(dbPath), "r");
      await db.sync();
      await parent.sync();
      const { dev, ino, size, mtimeNs } = await db.stat({ bigint: true });
      return {
        device: String(dev),
        inode: String(ino),
        size: String(size),
        mtimeNs: String(mtimeNs),
      };
    },
    catch: databaseFailure,
  });
});

export const verifyInstalledBackupDatabase = Effect.fn("BackupDatabase.verifyInstalled")(
  (dbPath: string, expected: PreparedDatabaseProof, homeDevice: string) =>
    Effect.tryPromise({
      try: async () => {
        await using db = await openPreparedDatabase(dbPath);
        const stat = await db.stat({ bigint: true });
        if (
          !stat.isFile() ||
          String(stat.dev) !== homeDevice ||
          String(stat.ino) !== expected.inode ||
          String(stat.size) !== expected.size ||
          (stat.mode & 0o7777n) !== 0o600n ||
          stat.nlink !== 1n ||
          (expected.mtimeNs !== undefined && String(stat.mtimeNs) !== expected.mtimeNs) ||
          preparedDatabaseSlots(dbPath).some(
            (slot) => NodeFS.lstatSync(slot, { throwIfNoEntry: false }) !== undefined,
          )
        )
          throw new BackupDatabaseError({ reason: "database" });
      },
      catch: databaseFailure,
    }),
);
