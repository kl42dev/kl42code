import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Receiver-side peer child-status lookups match parent environment and thread without
  // scanning settled threads. Keep the predicate identical to ProjectionStore's query.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_delegated_from_idx
    ON orchestration_v2_projection_threads (
      json_extract(payload_json, '$.delegatedFrom.environmentId'),
      json_extract(payload_json, '$.delegatedFrom.threadId')
    )
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.delegatedFrom.threadId') IS NOT NULL
  `;

  // Tasks reads bound schedules per thread without subscribing to the whole environment list.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_thread
    ON scheduled_tasks(thread_id, updated_at)
    WHERE thread_id IS NOT NULL
  `;

  // Persists only owner-scoped boolean transitions for internal provider liveness signals
  // outside the public transcript. Marked unknown on process loss.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_thread_provider_liveness (
      thread_id TEXT NOT NULL,
      owner_key TEXT NOT NULL,
      source TEXT NOT NULL,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      run_id TEXT,
      provider_session_id TEXT,
      pending INTEGER NOT NULL,
      unknown INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, owner_key)
    )
  `;
});
