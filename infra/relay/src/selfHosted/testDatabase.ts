import { PGlite } from "@electric-sql/pglite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { migrate as drizzleMigrate } from "drizzle-orm/effect-postgres/migrator";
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

export const migrateBeforeTeams = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrations = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  const baseline = yield* fs.makeTempDirectoryScoped();
  const folders = yield* fs.readDirectory(migrations);
  for (const folder of folders.filter((name) => name <= lastSingleTeamMigration)) {
    yield* fs.symlink(path.join(migrations, folder), path.join(baseline, folder));
  }
  yield* drizzleMigrate(db, { migrationsFolder: baseline });
});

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
