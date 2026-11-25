import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_thread_task_stop_operations (
      operation_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      operation_kind TEXT NOT NULL CHECK (operation_kind IN ('tasks', 'composer')),
      selection_kind TEXT NOT NULL CHECK (selection_kind IN ('row', 'all')),
      request_method TEXT NOT NULL,
      destination_environment_id TEXT NOT NULL,
      principal TEXT NOT NULL,
      audience TEXT NOT NULL CHECK (audience IN ('ordinary', 'viewer', 'trusted-operator', 'linked')),
      canonical_request_digest TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
      operation_refusal_reason TEXT,
      requested_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_ops_thread_history_idx
    ON orchestration_v2_thread_task_stop_operations(thread_id, operation_kind, requested_at DESC, operation_id DESC)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_ops_thread_settled_idx
    ON orchestration_v2_thread_task_stop_operations(thread_id, operation_kind, settled, requested_at DESC, operation_id DESC)
  `;

  yield* sql`
    CREATE TABLE orchestration_v2_thread_task_stop_targets (
      operation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      row_key TEXT NOT NULL,
      action TEXT NOT NULL,
      expected_generation TEXT,
      target_kind TEXT NOT NULL CHECK (
        target_kind IN ('sync', 'provider', 'force', 'local_delegate', 'remote_delegate', 'composer')
      ),
      phase TEXT NOT NULL CHECK (phase IN ('pending', 'claimed', 'issued', 'settled')),
      outcome_state TEXT NOT NULL CHECK (
        outcome_state IN (
          'accepted',
          'outstanding',
          'confirmed',
          'ended',
          'refused',
          'unsupported',
          'failed'
        )
      ),
      outcome_json TEXT NOT NULL,
      coalesce_key TEXT,
      leader_operation_id TEXT,
      leader_ordinal INTEGER,
      payload_json TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      issued_at TEXT,
      settled_at TEXT,
      PRIMARY KEY (operation_id, ordinal)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_pending_claim_idx
    ON orchestration_v2_thread_task_stop_targets(available_at, created_at, operation_id, ordinal)
    WHERE leader_operation_id IS NULL AND phase = 'pending'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_claimed_claim_idx
    ON orchestration_v2_thread_task_stop_targets(lease_expires_at, available_at, created_at, operation_id, ordinal)
    WHERE leader_operation_id IS NULL AND phase = 'claimed'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_unsettled_idx
    ON orchestration_v2_thread_task_stop_targets(phase)
    WHERE leader_operation_id IS NULL AND phase != 'settled'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_coalesce_idx
    ON orchestration_v2_thread_task_stop_targets(thread_id, coalesce_key, created_at, operation_id, ordinal)
    WHERE coalesce_key IS NOT NULL AND leader_operation_id IS NULL AND phase != 'settled'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_leader_idx
    ON orchestration_v2_thread_task_stop_targets(leader_operation_id, leader_ordinal)
    WHERE leader_operation_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_task_stop_targets_thread_idx
    ON orchestration_v2_thread_task_stop_targets(thread_id, operation_id, ordinal)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_start_run_idx
    ON orchestration_v2_effect_outbox(thread_id, json_extract(payload_json, '$.runId'), effect_id)
    WHERE effect_type = 'provider-turn.start' AND json_valid(payload_json)
  `;

  // Durable queue generation rotates on queue entry, payload replacement, and user-message edits,
  // while preserving the token across hold/resume and reorder updates.
  yield* sql`
    ALTER TABLE orchestration_v2_projection_runs ADD COLUMN queue_generation TEXT NOT NULL DEFAULT ''
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runs
    SET queue_generation = lower(hex(randomblob(16)))
    WHERE status = 'queued' AND queue_generation = ''
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_runs_queue_gen_insert
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN NEW.status = 'queued' AND NEW.queue_generation = ''
    BEGIN
      UPDATE orchestration_v2_projection_runs
      SET queue_generation = lower(hex(randomblob(16)))
      WHERE rowid = NEW.rowid;
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_runs_queue_gen_update
    AFTER UPDATE OF status, payload_json ON orchestration_v2_projection_runs
    WHEN NEW.status = 'queued'
      AND (
        OLD.status IS NOT 'queued'
        OR OLD.queue_generation = ''
        OR (
          CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.userMessageId') END
          IS NOT
          CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.userMessageId') END
        )
      )
    BEGIN
      UPDATE orchestration_v2_projection_runs
      SET queue_generation = lower(hex(randomblob(16)))
      WHERE rowid = NEW.rowid;
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_messages_queue_gen_edit
    AFTER UPDATE OF payload_json ON orchestration_v2_projection_messages
    WHEN NEW.role = 'user' AND OLD.payload_json IS NOT NEW.payload_json
    BEGIN
      UPDATE orchestration_v2_projection_runs
      SET queue_generation = lower(hex(randomblob(16)))
      WHERE thread_id = NEW.thread_id
        AND status = 'queued'
        AND (
          run_id = NEW.run_id
          OR (
            json_valid(payload_json)
            AND json_extract(payload_json, '$.userMessageId') = NEW.message_id
          )
        );
    END
  `;

  // Internal schedule config generation rotates on semantic config changes and same-ID recreation,
  // while preserving the token across bookkeeping writes and no-op saves.
  yield* sql`
    ALTER TABLE scheduled_tasks ADD COLUMN config_generation TEXT NOT NULL DEFAULT ''
  `;
  yield* sql`
    UPDATE scheduled_tasks
    SET config_generation = lower(hex(randomblob(16)))
    WHERE config_generation = ''
  `;
  yield* sql`
    CREATE TRIGGER scheduled_tasks_config_gen_insert
    AFTER INSERT ON scheduled_tasks
    WHEN NEW.config_generation = ''
    BEGIN
      UPDATE scheduled_tasks
      SET config_generation = lower(hex(randomblob(16)))
      WHERE rowid = NEW.rowid;
    END
  `;
  yield* sql`
    CREATE TRIGGER scheduled_tasks_config_gen_update
    AFTER UPDATE OF
      enabled,
      schedule_json,
      prompt,
      title,
      project_id,
      thread_id,
      thread_mode,
      workspace_strategy_json,
      model_selection_json,
      runtime_mode,
      interaction_mode
    ON scheduled_tasks
    WHEN
      OLD.enabled IS NOT NEW.enabled
      OR OLD.schedule_json IS NOT NEW.schedule_json
      OR OLD.prompt IS NOT NEW.prompt
      OR OLD.title IS NOT NEW.title
      OR OLD.project_id IS NOT NEW.project_id
      OR OLD.thread_id IS NOT NEW.thread_id
      OR OLD.thread_mode IS NOT NEW.thread_mode
      OR OLD.workspace_strategy_json IS NOT NEW.workspace_strategy_json
      OR OLD.model_selection_json IS NOT NEW.model_selection_json
      OR OLD.runtime_mode IS NOT NEW.runtime_mode
      OR OLD.interaction_mode IS NOT NEW.interaction_mode
    BEGIN
      UPDATE scheduled_tasks
      SET config_generation = lower(hex(randomblob(16)))
      WHERE rowid = NEW.rowid;
    END
  `;
});
