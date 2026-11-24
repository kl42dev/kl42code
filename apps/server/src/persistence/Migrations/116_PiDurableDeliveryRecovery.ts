import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_deliveries (
      effect_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version = 1),
      operation TEXT NOT NULL CHECK (operation IN ('start', 'maintenance', 'steer', 'decision', 'interrupt')),
      thread_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      message_id TEXT,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      creation_id TEXT,
      phase TEXT NOT NULL DEFAULT 'reserved'
        CHECK (phase IN ('reserved', 'may-have-sent', 'admitted', 'terminal', 'declined')),
      fence TEXT CHECK (fence IN ('recovery', 'stop', 'drain')),
      owner_epoch TEXT,
      controller_generation INTEGER,
      envelope_json TEXT,
      proof_json TEXT,
      absence_json TEXT,
      receipt_revision INTEGER,
      UNIQUE (effect_id, storage_id)
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX orchestration_v2_pi_durable_one_start
    ON orchestration_v2_pi_durable_deliveries(run_id)
    WHERE operation IN ('start', 'maintenance') AND phase IN ('reserved', 'may-have-sent', 'admitted')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_thread_fence
    ON orchestration_v2_pi_durable_deliveries(thread_id, fence) WHERE fence IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_pi_durable_instance
    ON orchestration_v2_pi_durable_deliveries(instance_id, phase)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_cursors (
      effect_id TEXT NOT NULL,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      version INTEGER NOT NULL CHECK (version = 1),
      epoch TEXT NOT NULL,
      unit_token TEXT NOT NULL,
      native_epoch TEXT,
      native_sequence INTEGER,
      raw_entry INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      anchors_json TEXT NOT NULL,
      CHECK ((native_epoch IS NULL) = (native_sequence IS NULL)),
      PRIMARY KEY (effect_id, storage_id, conversation_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_consumed_sources (
      effect_id TEXT NOT NULL,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY (effect_id, storage_id, conversation_id, source_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_projector_items (
      effect_id TEXT NOT NULL,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      native_key TEXT NOT NULL,
      anchor_json TEXT NOT NULL,
      PRIMARY KEY (effect_id, storage_id, conversation_id, native_key)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_owned_conversations (
      effect_id TEXT NOT NULL,
      storage_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL CHECK (conversation_id > 0),
      parent_conversation_id INTEGER NOT NULL CHECK (parent_conversation_id != conversation_id),
      PRIMARY KEY (effect_id, storage_id, conversation_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_waits (
      wait_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT UNIQUE NOT NULL,
      run_effect_id TEXT NOT NULL,
      wait_json TEXT NOT NULL,
      response_effect_id TEXT UNIQUE,
      decision_json TEXT,
      receipt_json TEXT
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_pi_durable_attachment_refs (
      attachment_id TEXT NOT NULL,
      effect_id TEXT NOT NULL,
      PRIMARY KEY (attachment_id, effect_id)
    ) WITHOUT ROWID
  `;
});
