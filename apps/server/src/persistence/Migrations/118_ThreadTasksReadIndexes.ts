import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Receiver-side peer child-status lookups match parent environment, parent thread, and
  // requested child thread IDs directly in the index without scanning sibling children.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_delegated_from_idx
    ON orchestration_v2_projection_threads (
      json_extract(payload_json, '$.delegatedFrom.environmentId'),
      json_extract(payload_json, '$.delegatedFrom.threadId'),
      thread_id
    )
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.delegatedFrom.threadId') IS NOT NULL
  `;

  // Active-work run lookups separate live statuses and open completion cohorts from settled runs.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_active_idx
    ON orchestration_v2_projection_runs (thread_id, ordinal, run_id, status)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_open_completion_idx
    ON orchestration_v2_projection_runs (thread_id, run_id)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
  `;

  // Active-work subagent lookups separate active, pending-delivery, and delegated children from
  // settled native subagent history.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_idx
    ON orchestration_v2_projection_subagents (thread_id, subagent_id, run_id, provider_thread_id)
    WHERE status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_delivery_open_idx
    ON orchestration_v2_projection_subagents (thread_id, subagent_id, run_id)
    WHERE completion_delivery_state IN ('pending', 'claimed')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_delegated_child_idx
    ON orchestration_v2_projection_subagents (thread_id, subagent_id, child_thread_id, run_id)
    WHERE origin = 'app_owned'
      AND (
        child_thread_id IS NOT NULL
        OR (json_valid(payload_json) AND json_extract(payload_json, '$.remoteChild.threadId') IS NOT NULL)
      )
  `;

  // Active-work provider-thread and provider-turn lookups avoid scanning closed history.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_thread_active_idx
    ON orchestration_v2_projection_provider_threads (thread_id, provider_thread_id)
    WHERE thread_id IS NOT NULL
      AND (
        status = 'active'
        OR (json_valid(payload_json) AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)
      )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_owner_active_idx
    ON orchestration_v2_projection_provider_threads (owner_node_id, provider_thread_id)
    WHERE owner_node_id IS NOT NULL
      AND (
        status = 'active'
        OR (json_valid(payload_json) AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)
      )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_thread_active_idx
    ON orchestration_v2_projection_provider_turns (thread_id, provider_turn_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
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
