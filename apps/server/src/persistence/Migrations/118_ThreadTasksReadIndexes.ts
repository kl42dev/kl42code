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
    WHERE status != 'rolled_back'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
  `;

  // Active-work interrupt-request lookup seeks only unresponsive run_interrupt_request items for live runs.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_interrupt_request_idx
    ON orchestration_v2_projection_turn_items (run_id, ordinal, turn_item_id)
    WHERE type = 'run_interrupt_request'
      AND run_id IS NOT NULL
      AND json_valid(payload_json)
      AND json_type(payload_json, '$.unresponsiveAt') IS NOT NULL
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

  // Trigger-maintained thread_id -> active/roster owner-node provider_threads lookup so
  // Tasks owner and child queries seek O(active) without scanning orchestration_v2_projection_nodes.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_owner_node_provider_threads (
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      has_roster INTEGER NOT NULL,
      PRIMARY KEY (thread_id, provider_thread_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_owner_node_provider_threads_pt_idx
    ON orchestration_v2_projection_owner_node_provider_threads (provider_thread_id)
  `;
  yield* sql`
    INSERT OR REPLACE INTO orchestration_v2_projection_owner_node_provider_threads (
      thread_id,
      provider_thread_id,
      has_roster
    )
    SELECT
      owner.thread_id,
      owned.provider_thread_id,
      CASE
        WHEN json_valid(owned.payload_json)
          AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0
        THEN 1
        ELSE 0
      END
    FROM orchestration_v2_projection_provider_threads AS owned
    JOIN orchestration_v2_projection_nodes AS owner
      ON owner.node_id = owned.owner_node_id
    WHERE owned.owner_node_id IS NOT NULL
      AND (
        owned.status = 'active'
        OR (json_valid(owned.payload_json) AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0)
      )
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_insert
    AFTER INSERT ON orchestration_v2_projection_provider_threads
    WHEN new.owner_node_id IS NOT NULL
      AND (
        new.status = 'active'
        OR (json_valid(new.payload_json) AND json_array_length(new.payload_json, '$.pendingBackgroundTasks') > 0)
      )
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_projection_owner_node_provider_threads (
        thread_id,
        provider_thread_id,
        has_roster
      )
      SELECT
        owner.thread_id,
        new.provider_thread_id,
        CASE
          WHEN json_valid(new.payload_json)
            AND json_array_length(new.payload_json, '$.pendingBackgroundTasks') > 0
          THEN 1
          ELSE 0
        END
      FROM orchestration_v2_projection_nodes AS owner
      WHERE owner.node_id = new.owner_node_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_update
    AFTER UPDATE OF owner_node_id, status, payload_json ON orchestration_v2_projection_provider_threads
    WHEN old.owner_node_id IS NOT NULL OR new.owner_node_id IS NOT NULL
    BEGIN
      DELETE FROM orchestration_v2_projection_owner_node_provider_threads
      WHERE provider_thread_id = old.provider_thread_id;
      INSERT OR REPLACE INTO orchestration_v2_projection_owner_node_provider_threads (
        thread_id,
        provider_thread_id,
        has_roster
      )
      SELECT
        owner.thread_id,
        new.provider_thread_id,
        CASE
          WHEN json_valid(new.payload_json)
            AND json_array_length(new.payload_json, '$.pendingBackgroundTasks') > 0
          THEN 1
          ELSE 0
        END
      FROM orchestration_v2_projection_nodes AS owner
      WHERE new.owner_node_id IS NOT NULL
        AND owner.node_id = new.owner_node_id
        AND (
          new.status = 'active'
          OR (json_valid(new.payload_json) AND json_array_length(new.payload_json, '$.pendingBackgroundTasks') > 0)
        );
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_delete
    AFTER DELETE ON orchestration_v2_projection_provider_threads
    WHEN old.owner_node_id IS NOT NULL
    BEGIN
      DELETE FROM orchestration_v2_projection_owner_node_provider_threads
      WHERE provider_thread_id = old.provider_thread_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_node_insert
    AFTER INSERT ON orchestration_v2_projection_nodes
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_projection_owner_node_provider_threads (
        thread_id,
        provider_thread_id,
        has_roster
      )
      SELECT
        new.thread_id,
        owned.provider_thread_id,
        CASE
          WHEN json_valid(owned.payload_json)
            AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0
          THEN 1
          ELSE 0
        END
      FROM orchestration_v2_projection_provider_threads AS owned
      WHERE owned.owner_node_id = new.node_id
        AND (
          owned.status = 'active'
          OR (json_valid(owned.payload_json) AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0)
        );
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_node_update
    AFTER UPDATE OF thread_id ON orchestration_v2_projection_nodes
    WHEN old.thread_id IS NOT new.thread_id
    BEGIN
      DELETE FROM orchestration_v2_projection_owner_node_provider_threads
      WHERE thread_id = old.thread_id
        AND provider_thread_id IN (
          SELECT provider_thread_id
          FROM orchestration_v2_projection_provider_threads
          WHERE owner_node_id = new.node_id
            AND (
              status = 'active'
              OR (json_valid(payload_json) AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)
            )
        );
      INSERT OR REPLACE INTO orchestration_v2_projection_owner_node_provider_threads (
        thread_id,
        provider_thread_id,
        has_roster
      )
      SELECT
        new.thread_id,
        owned.provider_thread_id,
        CASE
          WHEN json_valid(owned.payload_json)
            AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0
          THEN 1
          ELSE 0
        END
      FROM orchestration_v2_projection_provider_threads AS owned
      WHERE owned.owner_node_id = new.node_id
        AND (
          owned.status = 'active'
          OR (json_valid(owned.payload_json) AND json_array_length(owned.payload_json, '$.pendingBackgroundTasks') > 0)
        );
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS orchestration_v2_owner_node_pt_node_delete
    AFTER DELETE ON orchestration_v2_projection_nodes
    BEGIN
      DELETE FROM orchestration_v2_projection_owner_node_provider_threads
      WHERE thread_id = old.thread_id
        AND provider_thread_id IN (
          SELECT provider_thread_id
          FROM orchestration_v2_projection_provider_threads
          WHERE owner_node_id = old.node_id
            AND (
              status = 'active'
              OR (json_valid(payload_json) AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)
            )
        );
    END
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
