import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_context_rescue_threads (
      thread_id TEXT PRIMARY KEY,
      spent_sequence INTEGER NOT NULL DEFAULT 0,
      prompt_sequence INTEGER NOT NULL DEFAULT 0,
      stop_generation INTEGER NOT NULL DEFAULT 0,
      queue_held INTEGER NOT NULL DEFAULT 0,
      receipt_id TEXT
    )
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_context_rescue_prompts (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      message_sequence INTEGER NOT NULL,
      revision TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_context_rescue_prompts_thread_idx
    ON orchestration_v2_context_rescue_prompts(thread_id)
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_context_rescue_attempts (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      cut_digest TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_context_rescue_attempts_thread_idx
    ON orchestration_v2_context_rescue_attempts(thread_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_context_rescue_attempts_reserved_idx
    ON orchestration_v2_context_rescue_attempts(phase) WHERE phase = 'reserved'
  `;
});
