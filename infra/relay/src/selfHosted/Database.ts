import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/effect-postgres/migrator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";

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
          default_transaction_isolation: "read committed",
          statement_timeout: "30s",
          idle_in_transaction_session_timeout: "30s",
        },
      }),
    ),
  );

export const migrate = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL("../../migrations/postgres/", import.meta.url));
  const fs = yield* FileSystem.FileSystem;
  for (const migration of [
    "20261122202431_ws_connect_teams",
    "20261122222600_ws_connect_administrators",
    "20261122223420_ws_connect_audit_events",
    "20261123000556_ws_connect_accounts",
    "20261123001621_registry_publishers",
    "20261123012526_team_host_link_approvals",
    "20261123021556_ws_connect_audit_reads",
    "20261124133716_ws_connect_display_name",
  ]) {
    yield* fs.access(path.join(directory, migration, "migration.sql"));
  }
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      yield* db.$client`SET LOCAL statement_timeout = '0'`;
      yield* db.$client`SELECT pg_advisory_xact_lock(hashtextextended('ws-connect:migrations', 0))`;
      yield* drizzleMigrate(db, { migrationsFolder: directory });
    }),
  );
}).pipe(Effect.withSpan("wsConnect.database.migrate"));
