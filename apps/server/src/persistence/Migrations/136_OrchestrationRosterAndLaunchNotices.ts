import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_thread_links (
      source_thread_id TEXT NOT NULL,
      link_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_environment_id TEXT,
      target_thread_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      hidden_at TEXT,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (source_thread_id, link_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_thread_links_source_idx
    ON orchestration_v2_projection_thread_links (
      source_thread_id, hidden_at, updated_at DESC, link_id
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_thread_links_local_target_idx
    ON orchestration_v2_projection_thread_links (target_thread_id, source_thread_id)
    WHERE target_environment_id IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_launched_from_idx
    ON orchestration_v2_projection_threads (json_extract(payload_json, '$.launchedFrom.threadId'))
    WHERE deleted_at IS NULL AND json_valid(payload_json)
  `;
  // Callers still owed a `notifyOnCompletion` message, so a restart keeps waiting for the launch.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_launch_notices (
      notice_key TEXT PRIMARY KEY,
      caller_thread_id TEXT NOT NULL,
      environment_id TEXT,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      link TEXT,
      expires_at TEXT NOT NULL
    )
  `;
  // When a launch elsewhere was first sent, so a retry after a lost reply counts from there.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_launch_attempts (
      attempt_key TEXT PRIMARY KEY,
      first_attempt_at TEXT NOT NULL
    )
  `;
});
