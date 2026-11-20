import { PGlite } from "@electric-sql/pglite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";

import { pgliteStream } from "../testUtils/pgliteStream.ts";
import * as Database from "./Database.ts";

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
