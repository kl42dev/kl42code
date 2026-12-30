// @effect-diagnostics-next-line nodeBuiltinImport:off -- A random PostgreSQL fixture database name isolates each test.
import * as NodeCrypto from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { migrate as drizzleMigrate } from "drizzle-orm/effect-postgres/migrator";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as RelayDb from "../db.ts";
import { pgliteStream } from "../testUtils/pgliteStream.ts";
import * as Database from "./Database.ts";

export const lastSingleTeamMigration = "20261120122000_team_host_grants";

export const lateMigration = "20261118203809_relay_write_churn";

export const migrateThrough = Effect.fn("RelayTestDatabase.migrateThrough")(function* (
  last: string,
  without?: string,
) {
  const db = yield* RelayDb.RelayDb;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrations = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  const baseline = yield* fs.makeTempDirectoryScoped();
  const folders = yield* fs.readDirectory(migrations);
  for (const folder of folders.filter((name) => name <= last && name !== without)) {
    yield* fs.symlink(path.join(migrations, folder), path.join(baseline, folder));
  }
  yield* drizzleMigrate(db, { migrationsFolder: baseline });
});

export const migrateBeforeTeams = migrateThrough(lastSingleTeamMigration);

const layerPglite = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* () {
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create()),
      (pg) => Effect.promise(() => pg.close()),
    );
    return yield* PgClient.makeClient({
      stream: pgliteStream(pg),
      prepare: false,
      password: Redacted.make("pglite"),
    });
  }),
).pipe(Layer.provide(Reactivity.layer));

export const layerTestDatabase = Layer.merge(
  Database.layerFromClient.pipe(Layer.provide(layerPglite)),
  NodeServices.layer,
);
const layerNativeClient = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* () {
    const port = yield* Config.Port("TEAM_HOST_TEST_POSTGRES_PORT");
    const password = yield* Config.Redacted("TEAM_HOST_TEST_POSTGRES_PASSWORD");
    const options = {
      host: "127.0.0.1",
      port,
      username: "team_host_fixture",
      password,
      connectTimeout: "3 seconds",
    } as const;
    const root = yield* PgClient.makeClient({ ...options, database: "team_host_fixture" });
    const database = `teams_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    yield* Effect.acquireRelease(root`CREATE DATABASE ${root(database)}`, () =>
      root`DROP DATABASE ${root(database)}`.pipe(Effect.orDie),
    );
    return yield* PgClient.make({
      ...options,
      database,
      maxConnections: 4,
      startupParameters: {
        default_transaction_isolation: "read committed",
        statement_timeout: "5s",
      },
    });
  }),
).pipe(Layer.provide(Reactivity.layer));

export const layerNativeTeamDatabase = Layer.merge(
  Database.layerFromClient.pipe(Layer.provide(layerNativeClient)),
  NodeServices.layer,
);
