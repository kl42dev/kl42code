import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/effect-postgres/migrator";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";

export const layerFromClient = Layer.effect(
  RelayDb.RelayDb,
  Effect.gen(function* () {
    const client = yield* PgClient.PgClient;
    const db = yield* PgDrizzle.makeWithDefaults({ paramsInErrors: false });
    return RelayDb.RelayDb.of(Object.assign(db, { $client: client }));
  }),
);

export const layer = (url: Redacted.Redacted<string>) =>
  layerFromClient.pipe(
    Layer.provide(
      PgClient.layer({
        url,
        applicationName: "ws-connect",
        maxConnections: 10,
        acquireTimeout: "5 seconds",
        connectTimeout: "5 seconds",
        startupParameters: {
          search_path: "public",
          default_transaction_isolation: "read committed",
          statement_timeout: "30s",
          idle_in_transaction_session_timeout: "30s",
        },
      }),
    ),
  );

const vaultMigration = "20261202090000_ws_connect_vault";
export const vaultMigrationHash =
  "c4a4916ac01b53de1bed53632758726dcc19a4f87aefaab28d4f55a6c8aa2cf6";

const migrationNames = [
  "20260527044716_baseline",
  "20260601225421_add_mobile_device_label",
  "20260603035812_managed_endpoint_allocations",
  "20260706061126_migration",
  "20260727115225_migration",
  "20260727144838_migration",
  "20260906042516_android_devices",
  "20260918175607_long_thread_ids",
  "20260919015455_managed_endpoint_recovery",
  "20261004061459_hold_webhooks_while_offline",
  "20261005232034_managed_endpoint_tunnel_released_at",
  "20261020013101_upstream_api_pauses",
  "20261027210820_delivery_attempts_retention",
  "20261028062605_backfill_withdrawn_tunnel_allocations",
  "20261118203809_relay_write_churn",
  "20261120094408_connect_registry",
  "20261120103140_connect_registry_revision_clock",
  "20261120120000_ws_connect_auth",
  "20261120122000_team_host_grants",
  "20261122202431_ws_connect_teams",
  "20261122222600_ws_connect_administrators",
  "20261122223420_ws_connect_audit_events",
  "20261123000556_ws_connect_accounts",
  "20261123001621_registry_publishers",
  "20261123012526_team_host_link_approvals",
  "20261123021556_ws_connect_audit_reads",
  "20261124133716_ws_connect_display_name",
  vaultMigration,
] as const;

export class DatabasePreflightError extends Schema.TaggedError<DatabasePreflightError>()(
  "DatabasePreflightError",
  { message: Schema.String },
) {}

const migrationFilesError = new DatabasePreflightError({
  message: "WS Connect relay migration files do not match this build.",
});
const ledgerError = new DatabasePreflightError({
  message: "WS Connect has an incompatible relay migration ledger. Use matching relay code.",
});
const migrationRequired = new DatabasePreflightError({
  message: "Run the relay migration as the maintenance database owner before using WS Connect.",
});
const servingRoleError = new DatabasePreflightError({
  message: "Use a restricted PostgreSQL serving role for WS Connect.",
});
const servingGrantsError = new DatabasePreflightError({
  message: "The WS Connect role is missing required PostgreSQL serving grants.",
});
const migrationOwnershipError = new DatabasePreflightError({
  message:
    "The WS Connect maintenance database owner must own the drizzle schema and relay objects.",
});

const supportedMigrations = Effect.fn("wsConnect.database.supportedMigrations")(function* () {
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL("../../migrations/postgres/", import.meta.url));
  const fs = yield* FileSystem.FileSystem;
  for (const migration of migrationNames) {
    yield* fs.access(path.join(directory, migration, "migration.sql"));
  }
  const files = yield* Effect.try({
    try: () => readMigrationFiles({ migrationsFolder: directory }),
    catch: () => migrationFilesError,
  });
  if (
    files.length !== migrationNames.length ||
    files.some((file, index) => file.name !== migrationNames[index]) ||
    files.find((file) => file.name === vaultMigration)?.hash !== vaultMigrationHash
  ) {
    return yield* migrationFilesError;
  }
  return { directory, files };
});

const checkLedger = Effect.fn("wsConnect.database.checkLedger")(function* (
  files: ReadonlyArray<MigrationMeta>,
  phase: "serving" | "beforeMigration" | "afterMigration",
) {
  const allowPrefix = phase === "beforeMigration";
  const permissionError = phase === "serving" ? servingGrantsError : migrationOwnershipError;
  const { $client: sql } = yield* RelayDb.RelayDb;
  const [ledger] = yield* sql<{ present: boolean }>`
    SELECT pg_catalog.to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present
  `.pipe(
    Effect.mapError((error) =>
      error.reason._tag === "AuthorizationError" ? permissionError : ledgerError,
    ),
  );
  if (!ledger?.present) {
    if (allowPrefix) return;
    return yield* migrationRequired;
  }
  const rows = yield* sql<{ id: number; hash: string; created_at: string; name: string | null }>`
    SELECT id, hash, created_at::text, name FROM drizzle.__drizzle_migrations
    ORDER BY id LIMIT ${files.length + 1}
  `.pipe(
    Effect.mapError((error) =>
      error.reason._tag === "AuthorizationError" ? permissionError : ledgerError,
    ),
  );

  let previousId = 0;
  for (const [index, row] of rows.entries()) {
    const file = files[index];
    if (
      file === undefined ||
      !Number.isInteger(row.id) ||
      row.id <= previousId ||
      row.name !== file.name ||
      row.hash !== file.hash ||
      row.created_at !== String(file.folderMillis)
    ) {
      return yield* ledgerError;
    }
    previousId = row.id;
  }
  if (!allowPrefix && rows.length < files.length) return yield* migrationRequired;
});

export const assertMaintenanceOwner = Effect.fn("wsConnect.database.assertMaintenanceOwner")(
  function* () {
    const { $client: sql } = yield* RelayDb.RelayDb;
    const [role] = yield* sql<{ permitted: boolean }>`
      SELECT session_user = current_user AND NOT roles.rolsuper AND database.datdba = roles.oid
        AS permitted
      FROM pg_catalog.pg_roles AS roles
      JOIN pg_catalog.pg_database AS database ON database.datname = pg_catalog.current_database()
      WHERE roles.rolname = current_user
    `;
    if (!role?.permitted) {
      return yield* new DatabasePreflightError({
        message: "Run the relay migration as the non-superuser maintenance database owner.",
      });
    }
  },
);

const assertServingRole = Effect.fn("wsConnect.database.assertServingRole")(function* () {
  const { $client: sql } = yield* RelayDb.RelayDb;
  const [role] = yield* sql<{ restricted: boolean; has_grants: boolean }>`
    WITH reachable_roles AS (
      SELECT * FROM pg_catalog.pg_roles WHERE pg_catalog.pg_has_role(oid, 'MEMBER')
    ), supported_privileges AS (
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(pg_catalog.acldefault(
          'r', (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
        ))
        WHERE privilege_type = 'MAINTAIN'
      ) AS table_maintain
    ), application_schemas AS (
      SELECT oid, nspname, nspowner FROM pg_catalog.pg_namespace
      WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    ), application_relations AS (
      SELECT relation.oid, relation.relowner, relation.relkind, relation.relname, namespace.nspname
      FROM pg_catalog.pg_class AS relation
      JOIN application_schemas AS namespace ON namespace.oid = relation.relnamespace
      WHERE relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
    )
    SELECT session_user = current_user
       AND NOT EXISTS (
         SELECT 1 FROM reachable_roles AS role
         WHERE role.rolsuper OR role.rolcreaterole OR role.rolcreatedb
           OR role.rolreplication OR role.rolbypassrls OR role.oid = database.datdba
           OR role.rolname IN ('pg_maintain', 'pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files')
           OR pg_catalog.has_sequence_privilege(
             role.oid, 'drizzle.__drizzle_migrations_id_seq', 'USAGE, UPDATE'
           )
           OR pg_catalog.has_database_privilege(role.oid, database.oid, 'CREATE, TEMPORARY')
           OR pg_catalog.has_any_column_privilege(
             role.oid, 'drizzle.__drizzle_migrations', 'INSERT, UPDATE, REFERENCES'
           )
           OR pg_catalog.has_table_privilege(
             role.oid, 'drizzle.__drizzle_migrations', 'DELETE, TRUNCATE, TRIGGER'
           )
           OR pg_catalog.has_sequence_privilege(
             role.oid, 'public.ws_vault_audit_events_event_id_seq', 'UPDATE'
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM application_schemas AS namespace
         CROSS JOIN reachable_roles AS role
         WHERE role.oid = namespace.nspowner
           OR pg_catalog.has_schema_privilege(role.oid, namespace.oid, 'CREATE')
       )
       AND NOT EXISTS (
         SELECT 1 FROM application_relations AS relation
         JOIN reachable_roles AS role ON role.oid = relation.relowner
       )
       AND NOT EXISTS (
         SELECT 1 FROM application_relations AS relation
         CROSS JOIN reachable_roles AS role
         WHERE relation.nspname = 'public' AND relation.relkind IN ('r', 'p')
           AND (
             pg_catalog.has_any_column_privilege(role.oid, relation.oid, 'REFERENCES')
             OR pg_catalog.has_table_privilege(role.oid, relation.oid, 'TRIGGER, TRUNCATE')
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM application_relations AS relation
         CROSS JOIN reachable_roles AS role
         WHERE (relation.nspname = 'public' AND relation.relkind IN ('r', 'p')
           OR relation.nspname = 'drizzle' AND relation.relname = '__drizzle_migrations')
           AND CASE WHEN (SELECT table_maintain FROM supported_privileges)
             THEN pg_catalog.has_table_privilege(role.oid, relation.oid, 'MAINTAIN')
             ELSE false
           END
       ) AS restricted,
       pg_catalog.has_database_privilege(database.oid, 'CONNECT')
       AND pg_catalog.has_schema_privilege('public', 'USAGE')
       AND pg_catalog.has_schema_privilege('drizzle', 'USAGE')
       AND pg_catalog.has_table_privilege('drizzle.__drizzle_migrations', 'SELECT')
       AND pg_catalog.has_sequence_privilege('drizzle.__drizzle_migrations_id_seq', 'SELECT')
       AND pg_catalog.has_sequence_privilege('public.ws_vault_audit_events_event_id_seq', 'USAGE')
       AND pg_catalog.has_sequence_privilege('public.ws_vault_audit_events_event_id_seq', 'SELECT')
       AND NOT EXISTS (
         SELECT 1 FROM application_relations AS relation
         WHERE relation.nspname = 'public' AND relation.relkind IN ('r', 'p')
         AND NOT (
           pg_catalog.has_table_privilege(relation.oid, 'SELECT')
           AND pg_catalog.has_table_privilege(relation.oid, 'INSERT')
           AND pg_catalog.has_table_privilege(relation.oid, 'UPDATE')
           AND pg_catalog.has_table_privilege(relation.oid, 'DELETE')
         )
       ) AS has_grants
    FROM pg_catalog.pg_database AS database
    WHERE database.datname = pg_catalog.current_database()
  `.pipe(Effect.mapError(() => servingGrantsError));
  if (!role?.restricted) return yield* servingRoleError;
  if (!role.has_grants) return yield* servingGrantsError;
});

export const assertMigrationLedger = Effect.fn("wsConnect.database.assertMigrationLedger")(
  function* () {
    const { files } = yield* supportedMigrations();
    yield* checkLedger(files, "serving");
  },
);

export const assertServingDatabase = Effect.fn("wsConnect.database.assertServingDatabase")(
  function* () {
    const { $client: sql } = yield* RelayDb.RelayDb;
    yield* sql.withTransaction(assertMigrationLedger().pipe(Effect.andThen(assertServingRole())));
  },
);

const runMigrations = Effect.fn("wsConnect.database.migrate")(function* (requireOwner: boolean) {
  const db = yield* RelayDb.RelayDb;
  const { directory, files } = yield* supportedMigrations();
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      if (requireOwner) yield* assertMaintenanceOwner();
      yield* db.$client`SET LOCAL statement_timeout = '0'`;
      yield* db.$client`SET LOCAL search_path = public`;
      yield* db.$client`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ws-connect:migrations', 0))`;
      yield* checkLedger(files, "beforeMigration");
      yield* drizzleMigrate(db, { migrationsFolder: directory });
      yield* checkLedger(files, "afterMigration");
    }),
  );
});

// Existing isolated test databases apply the same migration transaction as their fixture owner.
export const migrate = runMigrations(false);
export const migrateAsOwner = runMigrations(true);
