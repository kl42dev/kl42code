import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE skill_operations (
      op_id TEXT PRIMARY KEY NOT NULL
        CHECK (length(op_id) = 32 AND op_id NOT GLOB '*[^a-f0-9]*'),
      issuer_session_id TEXT NOT NULL,
      request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
      target_identity TEXT NOT NULL CHECK (length(target_identity) BETWEEN 1 AND 1024),
      operation_kind TEXT NOT NULL CHECK (operation_kind IN (
        'install-link', 'install-copy', 'update', 'unlink', 'relink', 'forget', 'remove-copy',
        'setup', 'add-to-library', 'move', 'move-into-library', 'remove-local-revision', 'apply-migration'
      )),
      schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
      status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'conflict', 'partial', 'repair-required')),
      precondition_digest TEXT NOT NULL,
      plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
      preimage_ref TEXT CHECK (preimage_ref = op_id),
      reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes BETWEEN 0 AND 16777216),
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      CHECK ((status = 'pending') = (finished_at IS NULL)),
      CHECK (preimage_ref IS NOT NULL OR reserved_bytes = 0),
      UNIQUE (issuer_session_id, request_id)
    )
  `;

  yield* sql`
    CREATE TABLE skill_operation_steps (
      op_id TEXT NOT NULL REFERENCES skill_operations (op_id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      expected_preimage TEXT NOT NULL CHECK (json_valid(expected_preimage)),
      expected_postimage TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
      outcome TEXT CHECK (outcome IN ('applied', 'conflict', 'partial', 'repair-required')),
      CHECK ((state = 'pending') = (outcome IS NULL)),
      PRIMARY KEY (op_id, ordinal)
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX skill_operations_active_target_idx
    ON skill_operations (target_identity)
    WHERE status IN ('pending', 'repair-required')
  `;
  yield* sql`
    CREATE INDEX skill_operations_finished_at_idx
    ON skill_operations (finished_at DESC, op_id DESC)
    WHERE status IN ('applied', 'conflict', 'partial')
  `;
});
