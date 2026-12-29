import type { EnvironmentId } from "@t3tools/contracts";
import type {
  PersonalHostEnrollmentRecord,
  PersonalHostEnrollmentStatus,
} from "@t3tools/contracts/personalHostRelay";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { wsConnectUsers } from "./wsConnectAuthSchema.ts";

/**
 * An owner has at most one active row and one other row per environment, so an active environment
 * stays reachable while its re-enrollment is pending.
 */
export const wsPersonalHostEnrollments = pgTable(
  "ws_personal_host_enrollments",
  {
    enrollmentId: text("enrollment_id").primaryKey(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    ownerAccountId: uuid("owner_account_id")
      .notNull()
      .references(() => wsConnectUsers.userId),
    revision: integer("revision").notNull(),
    status: text("status").notNull().$type<PersonalHostEnrollmentStatus>(),
    challengeId: text("challenge_id").notNull(),
    challengeIssuedAt: bigint("challenge_issued_at", { mode: "number" }).notNull(),
    challengeExpiresAt: bigint("challenge_expires_at", { mode: "number" }).notNull(),
    relayIssuer: text("relay_issuer").notNull(),
    relayKeyThumbprint: text("relay_key_thumbprint").notNull(),
    enrollment: jsonb("enrollment").$type<
      NonNullable<PersonalHostEnrollmentRecord["enrollment"]> & {
        readonly environmentPublicKey: string;
      }
    >(),
    acceptanceDigest: text("acceptance_digest"),
  },
  (table) => [
    uniqueIndex("ws_personal_host_active_environment")
      .on(table.environmentId)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex("ws_personal_host_owner_inactive_environment")
      .on(table.ownerAccountId, table.environmentId)
      .where(sql`${table.status} <> 'active'`),
    check("ws_personal_host_enrollment_revision", sql`${table.revision} > 0`),
    check(
      "ws_personal_host_enrollment_status",
      sql`${table.status} IN ('pending', 'active', 'disabled')
        AND (${table.status} <> 'active' OR ${table.enrollment} IS NOT NULL)
        AND (${table.status} <> 'pending' OR ${table.enrollment} IS NULL)
        AND ((${table.enrollment} IS NULL) = (${table.acceptanceDigest} IS NULL))`,
    ),
    check(
      "ws_personal_host_challenge_lifetime",
      sql`${table.challengeExpiresAt} - ${table.challengeIssuedAt} BETWEEN 1 AND 300`,
    ),
  ],
);
