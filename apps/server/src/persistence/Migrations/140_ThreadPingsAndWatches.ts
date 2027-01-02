import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // digest_id marks the wake a ping was sent in; delivered_at says its agent was told.
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_pings (
      ping_id TEXT PRIMARY KEY,
      target_thread_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL DEFAULT '',
      who TEXT NOT NULL,
      why TEXT NOT NULL,
      payload TEXT,
      payload_bytes INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
      notify_on_resolve INTEGER NOT NULL DEFAULT 0,
      digest_id TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT,
      resolution_note TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS thread_pings_idempotency_idx
    ON thread_pings (target_thread_id, source_kind, source_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_pings_open_idx
    ON thread_pings (target_thread_id, created_at) WHERE status = 'open'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_pings_undelivered_idx
    ON thread_pings (target_thread_id) WHERE status = 'open' AND delivered_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_pings_closed_idx
    ON thread_pings (target_thread_id, resolved_at DESC) WHERE status <> 'open'
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_event_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      subscriber_thread_id TEXT NOT NULL,
      target_thread_id TEXT,
      target_project_id TEXT,
      events_json TEXT NOT NULL,
      one_shot INTEGER NOT NULL DEFAULT 1,
      why TEXT,
      fire_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      CHECK ((target_thread_id IS NULL) <> (target_project_id IS NULL))
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_event_subscriptions_thread_idx
    ON thread_event_subscriptions (target_thread_id) WHERE target_thread_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_event_subscriptions_project_idx
    ON thread_event_subscriptions (target_project_id) WHERE target_project_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_event_subscriptions_subscriber_idx
    ON thread_event_subscriptions (subscriber_thread_id)
  `;
  // wakes_json holds the times of the last wakes the server started, for the circuit breaker.
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_wake_state (
      thread_id TEXT PRIMARY KEY,
      paused_reason TEXT,
      paused_at TEXT,
      wakes_json TEXT NOT NULL DEFAULT '[]'
    )
  `;
});
