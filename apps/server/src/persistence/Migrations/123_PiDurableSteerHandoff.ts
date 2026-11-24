import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_queue_rechecks (
      thread_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      consumed_revision INTEGER NOT NULL DEFAULT 0
        CHECK (consumed_revision >= 0 AND consumed_revision <= revision)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_pending_rechecks
    ON orchestration_v2_pi_durable_queue_rechecks(thread_id) WHERE revision > consumed_revision
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_steer_handoffs (
      run_id TEXT PRIMARY KEY NOT NULL,
      attempt_id TEXT NOT NULL,
      steer_effect_id TEXT NOT NULL UNIQUE,
      predecessor_failed INTEGER NOT NULL DEFAULT 0 CHECK (predecessor_failed IN (0, 1)),
      failure_code TEXT,
      failure_class TEXT,
      readiness_effect_id TEXT,
      readiness_revision INTEGER NOT NULL DEFAULT 0 CHECK (readiness_revision >= 0),
      readiness_reason TEXT CHECK (readiness_reason IN (
        'workspace-unavailable', 'provider-disabled', 'policy-unavailable', 'binding-unverified'
      )),
      CHECK ((readiness_reason IS NULL) = (readiness_effect_id IS NULL))
    ) WITHOUT ROWID
  `;
});
