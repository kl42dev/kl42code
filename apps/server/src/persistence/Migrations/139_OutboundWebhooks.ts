import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The last orchestration event read for thread events, so a restart continues from it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_event_spine (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // Kept apart from the delivery log, which is pruned sooner than a change can repeat.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_event_spine_seen (
      event_id TEXT PRIMARY KEY,
      seen_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_event_spine_seen_at_idx
    ON orchestration_event_spine_seen (seen_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS outbound_webhooks (
      webhook_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      url TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('environment', 'project', 'thread')),
      project_id TEXT,
      thread_id TEXT,
      events_json TEXT NOT NULL,
      include_subagents INTEGER NOT NULL DEFAULT 0,
      include_snippet INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      disabled_reason TEXT,
      failed_in_a_row INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (scope = 'environment' AND project_id IS NULL AND thread_id IS NULL)
        OR (scope = 'project' AND project_id IS NOT NULL AND thread_id IS NULL)
        OR (scope = 'thread' AND project_id IS NULL AND thread_id IS NOT NULL)
      )
    )
  `;
  // delivery_id is the enqueue order, which is also the order a webhook is sent in.
  yield* sql`
    CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
      delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(webhook_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL,
      event TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'failed', 'expired')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      expires_at TEXT NOT NULL,
      status_code INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE (webhook_id, event_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_pending_idx
    ON outbound_webhook_deliveries (webhook_id, delivery_id)
    WHERE state = 'pending'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_log_idx
    ON outbound_webhook_deliveries (webhook_id, delivery_id)
  `;
});
