import type {
  WsConnectInvitationPurpose,
  WsConnectLibraryDisposition,
  WsConnectRole,
} from "@t3tools/contracts/wsConnectAuth";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const wsConnectUsers = pgTable(
  "ws_connect_users",
  {
    userId: uuid("user_id").primaryKey(),
    username: varchar("username", { length: 64 }).notNull().unique(),
    displayName: varchar("display_name", { length: 128 }),
    role: varchar("role", { length: 6 }).notNull().$type<WsConnectRole>(),
    enabled: boolean("enabled").notNull().default(true),
    legacyTeamJoinOnEnable: boolean("legacy_team_join_on_enable").notNull().default(false),
    passwordHash: text("password_hash"),
    state: text("state").notNull().default("active").$type<"pending" | "active" | "closed">(),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
    libraryDisposition: text("library_disposition").$type<WsConnectLibraryDisposition>(),
  },
  (table) => [
    check("ws_connect_users_role", sql`${table.role} in ('admin', 'member')`),
    check(
      "ws_connect_users_state",
      sql`${table.state} IN ('pending', 'active', 'closed')
        AND ((${table.state} = 'active') = (${table.passwordHash} IS NOT NULL))
        AND (${table.state} = 'active' OR NOT ${table.enabled})
        AND (${table.state} <> 'pending' OR ${table.role} = 'member')
        AND ((${table.state} = 'closed') = (${table.closedAt} IS NOT NULL))
        AND ((${table.state} = 'closed') = (${table.libraryDisposition} IS NOT NULL))
        AND ${table.libraryDisposition} IN ('kept', 'transferred', 'deleted') IS NOT FALSE`,
    ),
  ],
);

export const wsConnectInvitations = pgTable(
  "ws_connect_invitations",
  {
    invitationId: uuid("invitation_id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .unique()
      .references(() => wsConnectUsers.userId, { onDelete: "cascade" }),
    issuedBy: uuid("issued_by")
      .notNull()
      .references(() => wsConnectUsers.userId),
    purpose: text("purpose").notNull().$type<WsConnectInvitationPurpose>(),
    codeDigest: varchar("code_digest", { length: 64 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true, mode: "date" }),
    ticketDigest: varchar("ticket_digest", { length: 64 }).unique(),
    ticketExpiresAt: timestamp("ticket_expires_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    check("ws_connect_invitation_purpose", sql`${table.purpose} IN ('activate', 'reset')`),
    check(
      "ws_connect_invitation_redemption",
      sql`(${table.redeemedAt} IS NULL) = (${table.ticketDigest} IS NULL)
        AND (${table.redeemedAt} IS NULL) = (${table.ticketExpiresAt} IS NULL)`,
    ),
  ],
);

export const wsConnectSessions = pgTable(
  "ws_connect_sessions",
  {
    tokenDigest: varchar("token_digest", { length: 64 }).primaryKey(),
    sessionId: uuid("session_id").notNull().unique().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => wsConnectUsers.userId, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }),
    deviceLabel: varchar("device_label", { length: 128 }),
  },
  (table) => [
    index("ws_connect_sessions_user").on(table.userId),
    index("ws_connect_sessions_expiry").on(table.expiresAt),
  ],
);
