import type { WsConnectAuditDetails } from "@t3tools/contracts/wsConnectAudit";
import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const wsConnectAuditEvents = pgTable(
  "ws_connect_audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
    actorId: uuid("actor_id"),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    teamId: uuid("team_id"),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    details: jsonb("details").notNull().$type<WsConnectAuditDetails>(),
  },
  (table) => [
    index("ws_connect_audit_occurred_at").on(table.occurredAt, table.id),
    index("ws_connect_audit_team_occurred_at").on(table.teamId, table.occurredAt, table.id),
    index("ws_connect_audit_action_occurred_at").on(table.action, table.occurredAt, table.id),
    index("ws_connect_audit_target_occurred_at").on(table.targetId, table.occurredAt, table.id),
  ],
);
