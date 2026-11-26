import type { EnvironmentId } from "@t3tools/contracts";
import type {
  TeamHostEnrollmentRecord,
  TeamHostEnrollmentStatus,
  TeamHostRelayProfile,
} from "@t3tools/contracts/teamHostRelay";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { wsConnectTeams } from "./wsConnectTeamSchema.ts";

export const wsTeamHostEnrollments = pgTable(
  "ws_team_host_enrollments",
  {
    enrollmentId: text("enrollment_id").primaryKey(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    anchorTeamId: uuid("anchor_team_id")
      .notNull()
      .references(() => wsConnectTeams.id),
    revision: integer("revision").notNull(),
    current: boolean("current").notNull(),
    status: text("status").notNull().$type<TeamHostEnrollmentStatus>(),
    initiatingAccountId: text("initiating_account_id").notNull(),
    challengeId: text("challenge_id").notNull(),
    challengeIssuedAt: bigint("challenge_issued_at", { mode: "number" }).notNull(),
    challengeExpiresAt: bigint("challenge_expires_at", { mode: "number" }).notNull(),
    relayIssuer: text("relay_issuer").notNull(),
    relayKeyThumbprint: text("relay_key_thumbprint").notNull(),
    enrollment: jsonb("enrollment").$type<
      NonNullable<TeamHostEnrollmentRecord["enrollment"]> & {
        readonly environmentPublicKey: string;
      }
    >(),
    acceptanceDigest: text("acceptance_digest"),
  },
  (table) => [
    uniqueIndex("ws_team_host_current_environment")
      .on(table.environmentId)
      .where(sql`${table.current}`),
    index("ws_team_host_enrollments_anchor_team").on(table.anchorTeamId),
    check("ws_team_host_enrollment_revision", sql`${table.revision} > 0`),
    check(
      "ws_team_host_enrollment_status",
      sql`${table.status} IN ('pending', 'active', 'disabled')
        AND (${table.current} OR ${table.status} = 'disabled')
        AND (${table.status} <> 'active' OR ${table.enrollment} IS NOT NULL)
        AND (${table.status} <> 'pending' OR ${table.enrollment} IS NULL)
        AND ((${table.enrollment} IS NULL) = (${table.acceptanceDigest} IS NULL))`,
    ),
    check(
      "ws_team_host_challenge_lifetime",
      sql`${table.challengeExpiresAt} - ${table.challengeIssuedAt} BETWEEN 1 AND 300`,
    ),
  ],
);

export const wsTeamHostEnrollmentTeams = pgTable(
  "ws_team_host_enrollment_teams",
  {
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => wsTeamHostEnrollments.enrollmentId),
    teamId: uuid("team_id")
      .notNull()
      .references(() => wsConnectTeams.id),
    approvalId: text("approval_id"),
    approvalProfile: text("approval_profile").$type<TeamHostRelayProfile>(),
  },
  (table) => [
    primaryKey({ columns: [table.enrollmentId, table.teamId] }),
    index("ws_team_host_enrollment_teams_team").on(table.teamId),
    check(
      "ws_team_host_link_profile",
      sql`${table.approvalProfile} IS NULL OR (${table.approvalId} IS NOT NULL
        AND ${table.approvalProfile} IN ('viewer', 'trusted-operator'))`,
    ),
  ],
);

export const wsTeamHostLinkChallenges = pgTable(
  "ws_team_host_link_challenges",
  {
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => wsTeamHostEnrollments.enrollmentId),
    teamId: uuid("team_id")
      .notNull()
      .references(() => wsConnectTeams.id),
    teamName: text("team_name").notNull(),
    initiatingAccountId: uuid("initiating_account_id").notNull(),
    challengeId: text("challenge_id").notNull(),
    approvalId: text("approval_id").notNull(),
    issuedAt: bigint("issued_at", { mode: "number" }).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    profile: text("profile").notNull().$type<TeamHostRelayProfile>(),
  },
  (table) => [
    primaryKey({ columns: [table.enrollmentId, table.teamId] }),
    index("ws_team_host_link_challenges_team").on(table.teamId),
    check(
      "ws_team_host_link_challenge_lifetime",
      sql`${table.expiresAt} - ${table.issuedAt} BETWEEN 1 AND 300`,
    ),
    check(
      "ws_team_host_link_challenge_profile",
      sql`${table.profile} IN ('viewer', 'trusted-operator')`,
    ),
  ],
);

export const wsTeamHostGrants = pgTable(
  "ws_team_host_grants",
  {
    enrollmentId: text("enrollment_id").notNull(),
    teamId: uuid("team_id").notNull(),
    accountId: text("account_id").notNull(),
    grantId: text("grant_id").notNull().unique(),
    version: integer("version").notNull(),
    enabled: boolean("enabled").notNull(),
    profile: text("profile").notNull().$type<TeamHostRelayProfile>(),
  },
  (table) => [
    primaryKey({ columns: [table.enrollmentId, table.teamId, table.accountId] }),
    foreignKey({
      columns: [table.enrollmentId, table.teamId],
      foreignColumns: [wsTeamHostEnrollmentTeams.enrollmentId, wsTeamHostEnrollmentTeams.teamId],
    }),
    index("ws_team_host_enabled_grants_by_account")
      .on(table.accountId)
      .where(sql`${table.enabled}`),
    check("ws_team_host_grant_version", sql`${table.version} > 0`),
    check("ws_team_host_grant_profile", sql`${table.profile} IN ('viewer', 'trusted-operator')`),
  ],
);
