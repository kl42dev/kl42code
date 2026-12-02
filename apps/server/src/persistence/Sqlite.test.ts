// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import { inspectDatabaseReadOnly } from "./databaseMigrationHead.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: NodeFS.realpathSync(dbPath),
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number, options?: { readonly wal?: boolean }) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (options?.wal !== false) {
        yield* sql`PRAGMA journal_mode = WAL;`;
      }
      yield* runMigrations({ toMigrationInclusive });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = migrationManifest.at(-2)![0];
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect(
    "migrates pending DB and legacy V1 import under closed-scope owner, then releases owner before CLI execution",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // 1. Pending migration runs under closed-scope owner, then releases owner before body runs.
        const fixture1 = yield* acquireIsolatedHomeFixture("t3-sqlite-pending-", {
          createStateDir: true,
        });
        const config1 = yield* makeIsolatedServerConfig(fixture1);
        const pendingId = migrationManifest.at(-2)![0];
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* runMigrations({ toMigrationInclusive: pendingId });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config1.dbPath })));

        yield* Effect.gen(function* () {
          // Owner lock was already released after closed-scope setup!
          yield* Effect.scoped(
            ServerOwnership.holdServerOwnershipLock(config1.serverRuntimeStatePath),
          );
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly id: number }>`
            SELECT MAX(migration_id) AS id FROM effect_sql_migrations
          `;
          assert.equal(rows[0]?.id, migrationManifest.at(-1)![0]);
        }).pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layer(config1)),
            ),
          ),
        );

        // 2. Legacy V1 import (state.sqlite -> statev2.sqlite) waits for owner branch, then releases owner.
        const fixture2 = yield* acquireIsolatedHomeFixture("t3-sqlite-v1-import-", {
          createStateDir: true,
        });
        const config2 = yield* makeIsolatedServerConfig(fixture2);
        const v1Path = NodePath.join(config2.stateDir, "state.sqlite");
        yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: v1Path })),
        );
        assert.isFalse(yield* fs.exists(config2.dbPath));

        yield* Effect.gen(function* () {
          assert.isTrue(yield* fs.exists(config2.dbPath));
          // Owner is already released before CLI body executes.
          yield* Effect.scoped(
            ServerOwnership.holdServerOwnershipLock(config2.serverRuntimeStatePath),
          );
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly id: number }>`
            SELECT MAX(migration_id) AS id FROM effect_sql_migrations
          `;
          assert.equal(rows[0]?.id, migrationManifest.at(-1)![0]);
        }).pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layer(config2)),
            ),
          ),
        );
      }),
  );

  it.effect("current WAL shared path incurs no setup writes and non-WAL uses owned setup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* acquireIsolatedHomeFixture("t3-sqlite-nowrite-", {
        createStateDir: true,
      });
      const config = yield* makeIsolatedServerConfig(fixture);
      // Seed a current WAL DB with sqlite_stat1 populated and an abandoned .v2-import scratch dir.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`CREATE TABLE stat_probe(id INTEGER PRIMARY KEY)`;
        yield* sql`INSERT INTO stat_probe VALUES (1)`;
        yield* sql`ANALYZE stat_probe`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath })));
      const scratchDir = NodePath.join(config.stateDir, ".v2-import-999999-abc123");
      yield* fs.makeDirectory(scratchDir, { recursive: true });

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath);
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const stats = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM sqlite_stat1
            `;
            // Shared path did NOT clear sqlite_stat1 or sweep .v2-import scratch!
            assert.isAbove(stats[0]?.count ?? 0, 0);
            assert.isTrue(yield* fs.exists(scratchDir));
          }).pipe(
            Effect.provide(
              SqlitePersistence.layerCliStorage("ordinary").pipe(
                Layer.provide(ServerConfig.layer(config)),
              ),
            ),
          );
        }),
      );

      // Present non-WAL DB refuses while owned, and upgrades to WAL when unowned.
      const nonWalFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-nonwal-", {
        createStateDir: true,
      });
      const nonWalConfig = yield* makeIsolatedServerConfig(nonWalFixture);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = DELETE;`;
        yield* runMigrations();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: nonWalConfig.dbPath })));

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerOwnership.holdServerOwnershipLock(nonWalConfig.serverRuntimeStatePath);
          const ownedResult = yield* Effect.void.pipe(
            Effect.provide(
              SqlitePersistence.layerCliStorage("ordinary").pipe(
                Layer.provide(ServerConfig.layer(nonWalConfig)),
              ),
            ),
            Effect.result,
          );
          assert.equal(ownedResult._tag, "Failure");
          if (ownedResult._tag === "Failure") {
            assert.instanceOf(ownedResult.failure, SqlitePersistence.ServerOwnsDatabaseError);
          }
        }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const mode = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
        assert.equal(mode[0]?.journal_mode.toLowerCase(), "wal");
      }).pipe(
        Effect.provide(
          SqlitePersistence.layerCliStorage("ordinary").pipe(
            Layer.provide(ServerConfig.layer(nonWalConfig)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "live mode rejects missing, pending, and non-WAL DB without trying ownership, and preserves corrupt/incompatible errors and reentry mismatch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        // 1. Live mode rejects missing DB without creating stateDir or trying ownership.
        const missingFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-live-missing-");
        const missingConfig = yield* makeIsolatedServerConfig(missingFixture);
        const missingErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("live").pipe(
              Layer.provide(ServerConfig.layer(missingConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.equal(missingErr._tag, "CliDatabaseNotReadyError");
        if (missingErr._tag === "CliDatabaseNotReadyError") {
          assert.equal(missingErr.reason, "missing");
        }
        assert.isFalse(yield* fs.exists(missingConfig.stateDir));

        // 2. Live mode rejects pending DB and non-WAL DB without modifying them.
        const pendingFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-live-pending-", {
          createStateDir: true,
        });
        const pendingConfig = yield* makeIsolatedServerConfig(pendingFixture);
        const pendingId = migrationManifest.at(-2)![0];
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* runMigrations({ toMigrationInclusive: pendingId });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: pendingConfig.dbPath })));
        const pendingErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("live").pipe(
              Layer.provide(ServerConfig.layer(pendingConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.equal(pendingErr._tag, "CliDatabaseNotReadyError");
        if (pendingErr._tag === "CliDatabaseNotReadyError") {
          assert.equal(pendingErr.reason, "pending");
        }

        const nonWalFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-live-nonwal-", {
          createStateDir: true,
        });
        const nonWalConfig = yield* makeIsolatedServerConfig(nonWalFixture);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = DELETE;`;
          yield* runMigrations();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: nonWalConfig.dbPath })));
        const nonWalErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("live").pipe(
              Layer.provide(ServerConfig.layer(nonWalConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.equal(nonWalErr._tag, "CliDatabaseNotReadyError");
        if (nonWalErr._tag === "CliDatabaseNotReadyError") {
          assert.equal(nonWalErr.reason, "non_wal");
        }

        // 3. Corrupt DB and incompatible migration ledger preserve their failure paths.
        const corruptFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-corrupt-", {
          createStateDir: true,
        });
        const corruptConfig = yield* makeIsolatedServerConfig(corruptFixture);
        yield* fs.writeFileString(corruptConfig.dbPath, "definitely not sqlite\n");
        const corruptErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layer(corruptConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.isTrue(SqlError.isSqlError(corruptErr));
        assert.include(corruptErr.message, corruptConfig.dbPath);

        const incompatFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-incompat-", {
          createStateDir: true,
        });
        const incompatConfig = yield* makeIsolatedServerConfig(incompatFixture);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* sql`CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY NOT NULL, created_at DATETIME NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (999, 'FutureUnknownMigration')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: incompatConfig.dbPath })));
        const incompatErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layer(incompatConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.equal(incompatErr._tag, "MigrationError");

        // 4. Competing change appearing after owned setup's layout check fails reentry instead of running with stale proof.
        const reentryFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-reentry-", {
          createStateDir: true,
        });
        const reentryConfig = yield* makeIsolatedServerConfig(reentryFixture);
        let plantedFence = false;
        const fenceOnSetupFs = FileSystem.make({
          ...fs,
          readDirectory: (target, options) =>
            Effect.gen(function* () {
              const entries = yield* fs.readDirectory(target, options);
              if (!plantedFence && target === reentryConfig.stateDir) {
                plantedFence = true;
                yield* fs.writeFileString(
                  NodePath.join(reentryConfig.stateDir, "environment-restore-journal.json"),
                  '{"version":1}\n',
                );
              }
              return entries;
            }),
        });
        const reentryErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("ordinary").pipe(
              Layer.provide(ServerConfig.layer(reentryConfig)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fenceOnSetupFs)),
            ),
          ),
          Effect.flip,
        );
        assert.isTrue(plantedFence);
        assert.equal(reentryErr._tag, "SecretStoreAdmissionError");
        if (reentryErr._tag === "SecretStoreAdmissionError") {
          assert.equal(reentryErr.reason, "restore_journal");
        }
      }),
  );

  it.effect(
    "builds the database before the secret store on both owned and shared CLI storage branches",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        // 1. Owned branch: a failing DB must not leave a freshly created secrets directory.
        const ownedFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-order-owned-", {
          createStateDir: true,
        });
        const ownedConfig = yield* makeIsolatedServerConfig(ownedFixture);
        yield* fs.writeFileString(ownedConfig.dbPath, "not-a-sqlite-database");
        const ownedErr = yield* Effect.scoped(
          Effect.gen(function* () {
            const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
              baseDir: ownedConfig.baseDir,
              stateDir: ownedConfig.stateDir,
              mode: "shared",
              busyTimeoutMs: 0,
              createIfMissing: true,
            });
            return yield* Effect.void.pipe(
              Effect.provide(
                EnvironmentAuth.layerOwnedRuntime.pipe(
                  Layer.provide(ServerConfig.layer(ownedConfig)),
                  Layer.provide(Layer.succeed(SecretStoreAdmission.SecretStoreLayoutLease, lease)),
                ),
              ),
              Effect.flip,
            );
          }),
        );
        assert.isDefined(ownedErr);
        assert.isFalse(
          yield* fs.exists(ownedConfig.secretsDir),
          "owned branch must fail on DB before ServerSecretStore creates userdata/secrets",
        );

        // 2. Shared branch: on a closed current WAL DB (no -shm), SQLite opens (-shm present)
        //    strictly before ServerSecretStore creates userdata/secrets.
        const sharedFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-order-shared-", {
          createStateDir: true,
        });
        const sharedConfig = yield* makeIsolatedServerConfig(sharedFixture);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* runMigrations();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: sharedConfig.dbPath })));
        assert.isFalse(yield* fs.exists(`${sharedConfig.dbPath}-shm`));

        let shmPresentWhenSecretsCreated = false;
        const observingFs = FileSystem.make({
          ...fs,
          makeDirectory: (dirPath, options) =>
            Effect.gen(function* () {
              if (dirPath === sharedConfig.secretsDir) {
                shmPresentWhenSecretsCreated = yield* fs.exists(`${sharedConfig.dbPath}-shm`);
              }
              return yield* fs.makeDirectory(dirPath, options);
            }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`SELECT 1`;
          }).pipe(
            Effect.provide(
              SqlitePersistence.layerCliStorage("ordinary").pipe(
                Layer.provide(ServerConfig.layer(sharedConfig)),
              ),
            ),
            Effect.provideService(FileSystem.FileSystem, observingFs),
          ),
        );
        assert.isTrue(
          shmPresentWhenSecretsCreated,
          "shared branch must build SQLite before ServerSecretStore creates userdata/secrets",
        );
      }),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() !== "win32")(
    "supports symlinked statev2.sqlite and symlinked userdata state directory uniformly across server and CLI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        // 1. Symlinked statev2.sqlite pointing to an external regular WAL DB file.
        const dbLinkFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-symlink-db-", {
          createStateDir: true,
        });
        const dbLinkConfig = yield* makeIsolatedServerConfig(dbLinkFixture);
        const externalDbPath = NodePath.join(dbLinkFixture.fixtureRoot, "external-statev2.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* runMigrations();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: externalDbPath })));
        yield* fs.symlink(externalDbPath, dbLinkConfig.dbPath);

        const inspected = inspectDatabaseReadOnly(dbLinkConfig.dbPath);
        assert.equal(inspected.status, "current_wal");

        for (const mode of ["ordinary", "live"] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{ readonly ok: number }>`SELECT 1 AS ok`;
              assert.equal(rows[0]?.ok, 1);
            }).pipe(
              Effect.provide(
                SqlitePersistence.layerCliStorage(mode).pipe(
                  Layer.provide(ServerConfig.layer(dbLinkConfig)),
                ),
              ),
            ),
          );
        }

        // 2. Symlinked userdata state directory pointing to an external real directory.
        const dirLinkFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-symlink-state-", {
          createStateDir: false,
        });
        const externalStateDir = NodePath.join(dirLinkFixture.fixtureRoot, "real-userdata");
        NodeFS.mkdirSync(dirLinkFixture.baseDir, { recursive: true, mode: 0o700 });
        NodeFS.mkdirSync(externalStateDir, { recursive: true, mode: 0o700 });
        yield* fs.symlink(externalStateDir, dirLinkFixture.stateDir);
        const dirLinkConfig = yield* makeIsolatedServerConfig(dirLinkFixture);

        yield* ServerConfig.ensureMinimalStateDirectory(dirLinkConfig.stateDir);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly ok: number }>`SELECT 1 AS ok`;
            assert.equal(rows[0]?.ok, 1);
          }).pipe(
            Effect.provide(
              SqlitePersistence.layerCliStorage("ordinary").pipe(
                Layer.provide(ServerConfig.layer(dirLinkConfig)),
              ),
            ),
          ),
        );

        // 3. Dangling statev2.sqlite symlink reports unreadable (not missing) and fails closed.
        const danglingFixture = yield* acquireIsolatedHomeFixture("t3-sqlite-dangling-db-", {
          createStateDir: true,
        });
        const danglingConfig = yield* makeIsolatedServerConfig(danglingFixture);
        yield* fs.symlink(
          NodePath.join(danglingFixture.fixtureRoot, "missing-target.sqlite"),
          danglingConfig.dbPath,
        );
        assert.equal(inspectDatabaseReadOnly(danglingConfig.dbPath).status, "unreadable");
        const danglingErr = yield* Effect.void.pipe(
          Effect.provide(
            SqlitePersistence.layerCliStorage("live").pipe(
              Layer.provide(ServerConfig.layer(danglingConfig)),
            ),
          ),
          Effect.flip,
        );
        assert.isTrue(SqlError.isSqlError(danglingErr));
      }),
  );
});
