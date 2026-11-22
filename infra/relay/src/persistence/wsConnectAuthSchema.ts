import type { WsConnectRole } from "@t3tools/contracts/wsConnectAuth";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const wsConnectUsers = pgTable(
  "ws_connect_users",
  {
    userId: uuid("user_id").primaryKey(),
    username: varchar("username", { length: 64 }).notNull().unique(),
    role: varchar("role", { length: 6 }).notNull().$type<WsConnectRole>(),
    enabled: boolean("enabled").notNull().default(true),
    legacyTeamJoinOnEnable: boolean("legacy_team_join_on_enable").notNull().default(false),
    passwordHash: text("password_hash").notNull(),
  },
  (table) => [
    check("ws_connect_users_role", sql`${table.role} in ('admin', 'member')`),
    check("ws_connect_users_active_admin", sql`${table.role} <> 'admin' or ${table.enabled}`),
    uniqueIndex("ws_connect_users_one_admin")
      .on(table.role)
      .where(sql`${table.role} = 'admin'`),
  ],
);

export const wsConnectSessions = pgTable(
  "ws_connect_sessions",
  {
    tokenDigest: varchar("token_digest", { length: 64 }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => wsConnectUsers.userId, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    index("ws_connect_sessions_user").on(table.userId),
    index("ws_connect_sessions_expiry").on(table.expiresAt),
  ],
);
