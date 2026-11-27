import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE orchestration_v2_pi_durable_deliveries
    ADD COLUMN protected_start_stop_sequence INTEGER CHECK (protected_start_stop_sequence >= 0)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_deliveries_run_idx
    ON orchestration_v2_pi_durable_deliveries(thread_id, operation, run_id, attempt_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_first_steer
    ON orchestration_v2_effect_outbox(thread_id, json_extract(payload_json, '$.messageId'))
    WHERE effect_type = 'provider-turn.steer' AND json_valid(payload_json)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_stop_sequences (
      aggregate_kind TEXT NOT NULL CHECK (aggregate_kind IN ('thread', 'provider-host')),
      stream_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      PRIMARY KEY (aggregate_kind, stream_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO orchestration_v2_pi_durable_stop_sequences (aggregate_kind, stream_id, sequence)
    SELECT aggregate_kind, stream_id, MAX(sequence)
    FROM orchestration_events
    WHERE CASE
      WHEN aggregate_kind = 'provider-host' AND event_type = 'provider-host.queue-hold.updated'
        AND json_valid(payload_json) THEN json_extract(payload_json, '$.held') = 1
      WHEN aggregate_kind = 'thread' AND event_type = 'turn-item.updated'
        AND json_valid(payload_json) THEN json_extract(payload_json, '$.type') = 'run_interrupt_request'
    END
    GROUP BY aggregate_kind, stream_id
  `;
  // Retain the high-water mark when event history is pruned.
  yield* sql`
    CREATE TRIGGER orchestration_v2_pi_durable_stop_sequence_after_event
    AFTER INSERT ON orchestration_events
    WHEN CASE
      WHEN NEW.aggregate_kind = 'provider-host' AND NEW.event_type = 'provider-host.queue-hold.updated'
        AND json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.held') = 1
      WHEN NEW.aggregate_kind = 'thread' AND NEW.event_type = 'turn-item.updated'
        AND json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.type') = 'run_interrupt_request'
    END
    BEGIN
      INSERT INTO orchestration_v2_pi_durable_stop_sequences (aggregate_kind, stream_id, sequence)
      VALUES (NEW.aggregate_kind, NEW.stream_id, NEW.sequence)
      ON CONFLICT(aggregate_kind, stream_id) DO UPDATE SET sequence = excluded.sequence
      WHERE excluded.sequence > sequence;
    END
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_queue_rechecks (
      thread_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      consumed_revision INTEGER NOT NULL DEFAULT 0
        CHECK (consumed_revision >= 0 AND consumed_revision <= revision)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_protected_steers (
      effect_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      source_effect_id TEXT NOT NULL,
      text TEXT NOT NULL,
      follow_run_id TEXT NOT NULL UNIQUE,
      follow_attempt_id TEXT NOT NULL,
      follow_root_node_id TEXT NOT NULL,
      queue_ordinal INTEGER NOT NULL CHECK (queue_ordinal > 0),
      promoted INTEGER NOT NULL CHECK (promoted IN (0, 1)),
      stop_sequence INTEGER NOT NULL CHECK (stop_sequence >= 0),
      disposition TEXT CHECK (disposition IN ('queued', 'placed', 'withdrawn', 'follow-up')),
      UNIQUE (thread_id, message_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_unresolved_steers
    ON orchestration_v2_pi_durable_protected_steers(thread_id, effect_id)
    WHERE disposition IS NULL OR disposition = 'queued'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_unsent_steers_by_source
    ON orchestration_v2_pi_durable_protected_steers(source_effect_id) WHERE disposition IS NULL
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
        'workspace-unavailable', 'provider-disabled', 'policy-unavailable', 'binding-unverified',
        'credential-unavailable', 'model-unavailable'
      )),
      automatic_start_effect_id TEXT,
      automatic_stop_sequence INTEGER CHECK (automatic_stop_sequence >= 0),
      CHECK ((readiness_reason IS NULL) = (readiness_effect_id IS NULL)),
      CHECK ((automatic_start_effect_id IS NULL) = (automatic_stop_sequence IS NULL))
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_steer_allowances (
      thread_id TEXT NOT NULL,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      effect_id TEXT NOT NULL,
      run_ordinal INTEGER NOT NULL,
      stop_sequence INTEGER NOT NULL CHECK (stop_sequence >= 0),
      PRIMARY KEY (thread_id, storage_id, conversation_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_failure_queue_holds (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      predecessor_run_id TEXT NOT NULL,
      predecessor_attempt_id TEXT NOT NULL,
      stop_sequence INTEGER NOT NULL CHECK (stop_sequence >= 0),
      PRIMARY KEY (run_id, attempt_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_causal_holds
    ON orchestration_v2_pi_durable_failure_queue_holds(thread_id, predecessor_run_id, predecessor_attempt_id)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_queue_selections (
      command_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      stop_sequence INTEGER NOT NULL CHECK (stop_sequence >= 0),
      pending INTEGER NOT NULL DEFAULT 1 CHECK (pending IN (0, 1))
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE UNIQUE INDEX orchestration_v2_pi_durable_pending_selection
    ON orchestration_v2_pi_durable_queue_selections(thread_id) WHERE pending = 1
  `;
});
