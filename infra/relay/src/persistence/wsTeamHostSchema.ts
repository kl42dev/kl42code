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
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const wsTeamHostTeam = pgTable(
  "ws_team_host_team",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    teamId: uuid("team_id").notNull().defaultRandom(),
  },
  (table) => [check("ws_team_host_team_singleton", sql`${table.singleton}`)],
);

export const wsTeamHostEnrollments = pgTable(
  "ws_team_host_enrollments",
  {
    enrollmentId: text("enrollment_id").primaryKey(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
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

export const wsTeamHostGrants = pgTable(
  "ws_team_host_grants",
  {
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => wsTeamHostEnrollments.enrollmentId),
    accountId: text("account_id").notNull(),
    grantId: text("grant_id").notNull().unique(),
    version: integer("version").notNull(),
    enabled: boolean("enabled").notNull(),
    profile: text("profile").notNull().$type<TeamHostRelayProfile>(),
  },
  (table) => [
    primaryKey({ columns: [table.enrollmentId, table.accountId] }),
    index("ws_team_host_enabled_grants_by_account")
      .on(table.accountId)
      .where(sql`${table.enabled}`),
    check("ws_team_host_grant_version", sql`${table.version} > 0`),
    check("ws_team_host_grant_profile", sql`${table.profile} IN ('viewer', 'trusted-operator')`),
  ],
);
