import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE git_repository_bindings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, identity TEXT NOT NULL,
    UNIQUE (path, identity)
  )`;
  yield* sql`CREATE TABLE git_checkout_bindings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, path TEXT NOT NULL,
    parent_id INTEGER REFERENCES git_checkout_bindings(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('legacy', 'pending', 'plain', 'bound')),
    generation INTEGER NOT NULL DEFAULT 0, root TEXT, root_key TEXT, admin TEXT, admin_key TEXT,
    repository_id INTEGER REFERENCES git_repository_bindings(id),
    UNIQUE (project_id, path),
    CHECK (state <> 'bound' OR (repository_id IS NOT NULL AND root IS NOT NULL
      AND root_key IS NOT NULL AND admin IS NOT NULL AND admin_key IS NOT NULL))
  )`;
  yield* sql`CREATE INDEX git_checkout_binding_path ON git_checkout_bindings(path)`;
  yield* sql`CREATE INDEX git_checkout_binding_parent ON git_checkout_bindings(parent_id)`;
  const bindings = yield* Effect.promise(() => import("../../vcs/GitCheckoutBinding.ts"));
  yield* bindings.registerLegacyProjects;
});
