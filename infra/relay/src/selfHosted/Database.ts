import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/effect-postgres/migrator";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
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

export const layer = (url: Redacted.Redacted<string>, maxConnections = 10) =>
  layerFromClient.pipe(
    Layer.provide(
      PgClient.layerFrom(makePostgresClient(url, maxConnections)).pipe(
        Layer.provide(NodeFileSystem.layer),
      ),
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
  "20261229120000_personal_host_enrollments",
] as const;

export class DatabasePreflightError extends Schema.TaggedError<DatabasePreflightError>()(
  "DatabasePreflightError",
  { message: Schema.String },
) {}

export const isDatabasePreflightError = Schema.is(DatabasePreflightError);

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
export const servingGrantsError = new DatabasePreflightError({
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
  const allowSubset = phase === "beforeMigration";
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
    if (allowSubset) return;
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

  // IDs record application order, which differs from file order when an older migration lands late.
  const filesByName = new Map(files.map((file) => [file.name, file]));
  const seen = new Set<string>();
  let previousId = 0;
  for (const row of rows) {
    const file = row.name === null ? undefined : filesByName.get(row.name);
    if (
      file === undefined ||
      seen.has(file.name) ||
      !Number.isInteger(row.id) ||
      row.id <= previousId ||
      row.hash !== file.hash ||
      row.created_at !== String(file.folderMillis)
    ) {
      return yield* ledgerError;
    }
    seen.add(file.name);
    previousId = row.id;
  }
  if (!allowSubset && seen.size !== files.length) return yield* migrationRequired;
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

export interface DatabaseTarget {
  readonly database: string;
  readonly role: string;
}

const clientUrlOptions = new Set([
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "connect_timeout",
]);
const sslModes = new Set(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]);

export function parseDatabaseConnection(raw: string, liveComparison = false) {
  const invalid = new DatabasePreflightError({
    message: "Use an explicit PostgreSQL URL with a host, database and username.",
  });
  const url = URL.parse(raw);
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || url.hash) throw invalid;

  try {
    const options = new Map<string, string>();
    for (const [name, value] of url.searchParams) {
      if (!liveComparison && (!clientUrlOptions.has(name) || options.has(name))) {
        throw new DatabasePreflightError({
          message:
            "The PostgreSQL URL contains a target override or unsupported connection option.",
        });
      }
      if (value.includes("\0")) throw invalid;
      options.set(name, value);
    }
    const host =
      (liveComparison ? options.get("host") : undefined) ??
      decodeURIComponent(url.hostname.replace(/^\[|\]$/gu, ""));
    const portText = (liveComparison ? options.get("port") : undefined) ?? (url.port || "5432");
    const port = Number(portText);
    const database =
      (liveComparison ? options.get("dbname") : undefined) ??
      decodeURIComponent(url.pathname.slice(1));
    const role =
      (liveComparison ? options.get("user") : undefined) ?? decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (
      !host ||
      host.includes(",") ||
      !database ||
      !role ||
      [host, database, role, password].some((value) => value.includes("\0")) ||
      !/^\d+$/u.test(portText) ||
      port < 1 ||
      port > 65535
    ) {
      throw invalid;
    }
    const sslmode = options.get("sslmode") ?? "prefer";
    const timeout = options.get("connect_timeout") ?? "5";
    if (!liveComparison && (!sslModes.has(sslmode) || !/^[1-9]\d{0,8}$/u.test(timeout))) {
      throw invalid;
    }
    return { raw, host, port, database, role, password, sslmode, timeout, options };
  } catch (error) {
    throw isDatabasePreflightError(error) ? error : invalid;
  }
}

const readTlsFile = Effect.fn("wsConnect.database.readTlsFile")(function* (
  options: ReadonlyMap<string, string>,
  option: "sslrootcert" | "sslcert" | "sslkey",
) {
  const path = options.get(option);
  if (path === undefined) return undefined;
  const filesystem = yield* FileSystem.FileSystem;
  return yield* filesystem.readFileString(path).pipe(
    Effect.mapError(
      () =>
        new DatabasePreflightError({
          message: `Could not read the PostgreSQL ${option} file.`,
        }),
    ),
  );
});

const makePostgresClient = Effect.fn("wsConnect.database.makePostgresClient")(function* (
  url: Redacted.Redacted<string>,
  maxConnections: number,
) {
  const { options, sslmode } = yield* Effect.try({
    try: () => parseDatabaseConnection(Redacted.value(url), true),
    catch: (error) =>
      isDatabasePreflightError(error)
        ? error
        : new DatabasePreflightError({
            message: "Use an explicit PostgreSQL URL with a host, database and username.",
          }),
  });
  const configuration = {
    url,
    applicationName: "ws-connect",
    maxConnections,
    acquireTimeout: "5 seconds",
    connectTimeout: "5 seconds",
    startupParameters: {
      search_path: "public",
      default_transaction_isolation: "read committed",
      statement_timeout: "30s",
      idle_in_transaction_session_timeout: "30s",
    },
  } satisfies PgClient.PgPoolConfig;
  if (
    sslmode === "disable" ||
    !["sslrootcert", "sslcert", "sslkey"].some((option) => options.has(option))
  ) {
    return yield* PgClient.make(configuration);
  }
  const ca =
    options.get("sslrootcert") === "system"
      ? undefined
      : yield* readTlsFile(options, "sslrootcert");
  const cert = yield* readTlsFile(options, "sslcert");
  const key = yield* readTlsFile(options, "sslkey");
  return yield* PgClient.make({
    ...configuration,
    ssl: {
      ca,
      cert,
      key,
      ...(sslmode === "verify-ca" ? { checkServerIdentity: () => undefined } : {}),
    },
  });
});

export interface QuarantineProof extends DatabaseTarget {
  readonly maintenanceOwner: boolean;
  readonly ownsOtherDatabase: boolean;
  readonly publicConnect: boolean;
  readonly otherLoginConnect: boolean;
  readonly otherConnections: boolean;
  readonly empty: boolean;
}

export const quarantineProofSql = `
  SELECT database.datname AS database, current_user AS role,
    session_user = current_user AND NOT login.rolsuper AND login.oid = database.datdba
      AS "maintenanceOwner",
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_database AS other
      WHERE other.oid <> database.oid
        AND (other.datdba = login.oid OR pg_catalog.pg_has_role(login.oid, other.datdba, 'MEMBER'))
    ) AS "ownsOtherDatabase",
    EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(
        COALESCE(database.datacl, pg_catalog.acldefault('d', database.datdba))
      )
      WHERE grantee = 0 AND privilege_type = 'CONNECT'
    ) AS "publicConnect",
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS other
      WHERE other.rolcanlogin AND NOT other.rolsuper AND other.oid <> login.oid
        AND pg_catalog.has_database_privilege(other.oid, database.oid, 'CONNECT')
    ) AS "otherLoginConnect",
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_stat_activity
      WHERE datid = database.oid AND pid <> pg_catalog.pg_backend_pid()
    ) AS "otherConnections",
    NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_namespace
      WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema')
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_depend
      WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
        AND refobjid = 'public'::pg_catalog.regnamespace
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'
    ) AS empty
  FROM pg_catalog.pg_database AS database
  JOIN pg_catalog.pg_roles AS login ON login.rolname = current_user
  WHERE database.datname = pg_catalog.current_database()
`;

export function quarantineRefusal(
  proof: QuarantineProof | undefined,
  target: DatabaseTarget,
  requireEmpty = false,
) {
  if (proof?.database !== target.database) {
    return "The restore child connected to a different database than the quarantine target.";
  }
  if (proof.role !== target.role || proof.maintenanceOwner !== true) {
    return "Use the non-superuser maintenance owner of the quarantine database.";
  }
  if (proof.ownsOtherDatabase !== false) {
    return "Use a quarantine login that owns no other database.";
  }
  if (proof.publicConnect !== false) {
    return "Revoke CONNECT on the quarantine database from PUBLIC.";
  }
  if (proof.otherLoginConnect !== false) {
    return "Another PostgreSQL login has effective CONNECT on the quarantine database.";
  }
  if (proof.otherConnections !== false) {
    return "Another PostgreSQL connection is open to the quarantine database.";
  }
  if (requireEmpty && proof.empty !== true) {
    return "The quarantine database already contains objects. Restore into an empty database.";
  }
}

export const assertQuarantineDatabase = Effect.fn("wsConnect.database.assertQuarantineDatabase")(
  function* (target: DatabaseTarget, requireEmpty = false) {
    const { $client: sql } = yield* RelayDb.RelayDb;
    const [proof] = yield* sql.unsafe<QuarantineProof>(quarantineProofSql);
    const refusal = quarantineRefusal(proof, target, requireEmpty);
    if (refusal) return yield* new DatabasePreflightError({ message: refusal });
  },
);

export const assertServingRole = Effect.fn("wsConnect.database.assertServingRole")(function* () {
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

const runMigrations = Effect.fn("wsConnect.database.migrate")(function* (
  requireOwner: boolean,
  quarantine?: DatabaseTarget,
) {
  const db = yield* RelayDb.RelayDb;
  const { directory, files } = yield* supportedMigrations();
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      if (quarantine) yield* assertQuarantineDatabase(quarantine);
      else if (requireOwner) yield* assertMaintenanceOwner();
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

export const migrateQuarantine = (target: DatabaseTarget) => runMigrations(true, target);
