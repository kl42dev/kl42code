import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { wsConnectUsers } from "./wsConnectAuthSchema.ts";

export const wsConnectTeams = pgTable(
  "ws_connect_teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    legacyDefault: boolean("legacy_default").notNull().default(false),
  },
  (table) => [
    uniqueIndex("ws_connect_teams_legacy_default")
      .on(table.legacyDefault)
      .where(sql`${table.legacyDefault}`),
  ],
);

export const wsConnectTeamMembers = pgTable(
  "ws_connect_team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => wsConnectTeams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => wsConnectUsers.userId, { onDelete: "cascade" }),
    role: text("role").notNull().$type<WsConnectTeamRole>(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userId] }),
    check("ws_connect_team_members_role", sql`${table.role} IN ('admin', 'member')`),
    index("ws_connect_team_members_user").on(table.userId),
  ],
);
