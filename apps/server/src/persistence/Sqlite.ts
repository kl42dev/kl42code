import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  inspectDatabaseReadOnly,
  resolveCanonicalDatabasePath,
  type DatabaseReadOnlyInspection,
} from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import { runMigrations } from "./Migrations.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }
}

export class CliDatabaseNotReadyError extends Schema.TaggedError<CliDatabaseNotReadyError>()(
  "CliDatabaseNotReadyError",
  {
    stateDir: Schema.String,
    dbPath: Schema.String,
    reason: Schema.Literals(["missing", "pending", "non_wal"]),
  },
) {
  override get message(): string {
    return `The T3 Code database at ${this.dbPath} is not ready for shared live CLI access (${this.reason}).`;
  }
}

type CliStorageMode = "ordinary" | "live";

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The T3 Code database at ${dbPath} is damaged or is not a SQLite database, so T3 Code cannot start. To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`,
    }),
  });

const makeLayerSetup = <E, R>(migrate: Effect.Effect<unknown, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
      const tables = yield* sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
      if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
      yield* sql`PRAGMA journal_mode = WAL;`;
      // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
      // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
      yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
      // Keep statement journals and sort spills off the disk.
      // Large statements and open savepoints can increase peak memory use.
      yield* sql`PRAGMA temp_store = MEMORY;`;
      // PASSIVE checkpoints retain peak WAL size until the last connection closes.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      yield* migrate;
      // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
      // Connections cache stats; reload after deleting them.
      const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
      if (statTables.length > 0) {
        yield* sql`DELETE FROM sqlite_stat1;`;
        yield* sql`ANALYZE sqlite_schema;`;
      }
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

// Connection-local pragmas only: shared CLI opens never mutate journal mode, migrations, or statistics.
const layerSharedCurrentWalSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  }).pipe(Effect.withSpan("Sqlite.sharedSetup")),
);

const makeLayerFromPath = <E, R>(
  makeSetup: (dbPath: string) => Layer.Layer<never, E, R>,
  options?: { readonly createParentDirectory?: boolean },
) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (options?.createParentDirectory !== false) {
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
    }
    let resolvedDbPath = dbPath;
    if (dbPath !== ":memory:") {
      const resolved = resolveCanonicalDatabasePath(dbPath);
      if (resolved.status === "unreadable") {
        return Layer.effect(
          SqlClient.SqlClient,
          Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: resolved.cause,
                operation: "open",
                message:
                  resolved.cause instanceof Error
                    ? resolved.cause.message
                    : `Could not open ${dbPath}`,
              }),
            }),
          ),
        );
      }
      if (resolved.status === "file") {
        resolvedDbPath = resolved.canonicalPath;
      }
    }

    return Layer.provideMerge(
      makeSetup(resolvedDbPath),
      NodeSqliteClient.layer({
        filename: resolvedDbPath,
        readerWorker: true,
        // A slow disk then delays writes instead of freezing every client.
        writerWorker: true,
        spanAttributes: {
          "db.name": path.basename(resolvedDbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(
          SqlClient.SqlClient,
          Effect.fail(
            SqlError.isSqlError(error) && isDamagedDatabase(error)
              ? damagedDatabaseError(dbPath, error)
              : error,
          ),
        ),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

const layerSharedCurrentWal = makeLayerFromPath(() => layerSharedCurrentWalSetup, {
  createParentDirectory: false,
});

export const layerMemory = Layer.provideMerge(
  layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* initializeV2Database(dbPath);
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

const mapInspectionFailure = (
  dbPath: string,
  probed: Extract<
    DatabaseReadOnlyInspection,
    { readonly status: "incompatible" | "damaged" | "unreadable" }
  >,
) => {
  if (probed.status === "incompatible") {
    return Effect.fail(
      new Migrator.MigrationError({
        kind: "BadState",
        message: probed.message,
      }),
    );
  }
  const rawSqlError = new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause: probed.cause,
      operation: "open",
      message: probed.cause instanceof Error ? probed.cause.message : `Could not open ${dbPath}`,
    }),
  });
  return Effect.fail(
    probed.status === "damaged" ? damagedDatabaseError(dbPath, rawSqlError) : rawSqlError,
  );
};

const buildOrderedStorage = <E, R>(
  sqlLayer: Layer.Layer<SqlClient.SqlClient, E, R>,
  lease: SecretStoreAdmission.SecretStoreLayoutLeaseWitness,
) => {
  const leaseLayer = Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease);
  return Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return ServerSecretStore.layer.pipe(
        Layer.provideMerge(leaseLayer),
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
      );
    }),
  ).pipe(Layer.provide(sqlLayer));
};

/** Owned CLI storage branch: builds the database first, then the secret store with the inherited lease. */
export const layerOwnedCliStorage = Layer.unwrap(
  Effect.gen(function* () {
    const lease = yield* SecretStoreAdmission.SecretStoreLayoutLease;
    return buildOrderedStorage(layerConfig, lease);
  }),
);

export const layerCliStorage = (mode: CliStorageMode) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const stateStatus = SecretStoreAdmission.probeStateDirectoryStatus(config.stateDir);
      if (stateStatus === "not_directory") {
        return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
          reason: "unsafe_layout",
          baseDir: config.baseDir,
          stateDir: config.stateDir,
        });
      }
      if (stateStatus === "error") {
        return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
          reason: "lock_io",
          baseDir: config.baseDir,
          stateDir: config.stateDir,
        });
      }

      if (stateStatus === "absent") {
        if (mode === "live") {
          return yield* new CliDatabaseNotReadyError({
            stateDir: config.stateDir,
            dbPath: config.dbPath,
            reason: "missing",
          });
        }
      } else {
        const probeScope = yield* Scope.fork(yield* Effect.scope);
        const probeResult = yield* Effect.gen(function* () {
          const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            mode: "shared",
            busyTimeoutMs: 250,
            createIfMissing: true,
          }).pipe(Scope.provide(probeScope));
          const probed = inspectDatabaseReadOnly(config.dbPath);
          if (probed.status === "current_wal") {
            return { kind: "ready" as const, lease, canonicalPath: probed.canonicalPath };
          }
          return { kind: "other" as const, probed };
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value.kind === "ready"
              ? Effect.void
              : Scope.close(probeScope, Exit.void),
          ),
        );
        if (probeResult.kind === "ready") {
          return buildOrderedStorage(
            layerSharedCurrentWal(probeResult.canonicalPath),
            probeResult.lease,
          );
        }
        const { probed } = probeResult;
        if (
          probed.status === "incompatible" ||
          probed.status === "damaged" ||
          probed.status === "unreadable"
        ) {
          return yield* mapInspectionFailure(config.dbPath, probed);
        }
        if (mode === "live") {
          return yield* new CliDatabaseNotReadyError({
            stateDir: config.stateDir,
            dbPath: config.dbPath,
            reason: probed.status,
          });
        }
      }

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerConfig.ensureMinimalStateDirectory(config.stateDir).pipe(
            Effect.mapError(
              (cause) =>
                new SecretStoreAdmission.SecretStoreAdmissionError({
                  reason: "unsafe_layout",
                  baseDir: config.baseDir,
                  stateDir: config.stateDir,
                  cause,
                }),
            ),
          );
          yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
            Effect.catchTags({
              ServerAlreadyRunningError: ({ stateDir }) =>
                Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
            }),
          );
          const setupLease = yield* SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            mode: "shared",
            busyTimeoutMs: 250,
            createIfMissing: true,
          });
          const rechecked = inspectDatabaseReadOnly(config.dbPath);
          if (
            rechecked.status === "incompatible" ||
            rechecked.status === "damaged" ||
            rechecked.status === "unreadable"
          ) {
            return yield* mapInspectionFailure(config.dbPath, rechecked);
          }
          if (rechecked.status !== "current_wal") {
            yield* Effect.scoped(
              Layer.build(
                layerConfig.pipe(
                  Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
                  Layer.provide(
                    Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, setupLease),
                  ),
                ),
              ),
            );
          }
        }),
      );

      const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        mode: "shared",
        busyTimeoutMs: 250,
        createIfMissing: false,
      });
      const revalidated = inspectDatabaseReadOnly(config.dbPath);
      if (revalidated.status !== "current_wal") {
        if (
          revalidated.status === "incompatible" ||
          revalidated.status === "damaged" ||
          revalidated.status === "unreadable"
        ) {
          return yield* mapInspectionFailure(config.dbPath, revalidated);
        }
        return yield* new CliDatabaseNotReadyError({
          stateDir: config.stateDir,
          dbPath: config.dbPath,
          reason: revalidated.status,
        });
      }

      return buildOrderedStorage(layerSharedCurrentWal(revalidated.canonicalPath), lease);
    }),
  );

/** Compatibility wrapper for CLI storage: uses the same ordered preflight and admission as `layerCliStorage("ordinary")`. */
export const layerCliConfig = layerCliStorage("ordinary");
