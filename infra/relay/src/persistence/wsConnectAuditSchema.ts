import { ConnectRegistryPlacementKind } from "@t3tools/contracts/connectRegistry";
import { LibraryRevisionId } from "@t3tools/contracts/library";
import { TeamHostEnrollmentStatus, TeamHostRelayProfile } from "@t3tools/contracts/teamHostRelay";
import {
  WsConnectInvitationPurpose,
  WsConnectLibraryDisposition,
  WsConnectRole,
} from "@t3tools/contracts/wsConnectAuth";
import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import * as Schema from "effect/Schema";

const AuditState = Schema.Struct({
  username: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  role: Schema.optionalKey(WsConnectRole),
  enabled: Schema.optionalKey(Schema.Boolean),
  accountState: Schema.optionalKey(Schema.Literals(["pending", "active", "closed"])),
  libraryDisposition: Schema.optionalKey(WsConnectLibraryDisposition),
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(TeamHostEnrollmentStatus),
  profile: Schema.optionalKey(TeamHostRelayProfile),
  approvalId: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.Int),
  version: Schema.optionalKey(Schema.Int),
  kind: Schema.optionalKey(ConnectRegistryPlacementKind),
});

export const AuditDetails = Schema.Struct({
  before: Schema.optionalKey(Schema.NullOr(AuditState)),
  after: Schema.optionalKey(Schema.NullOr(AuditState)),
  sessionsRevoked: Schema.optionalKey(Schema.Int),
  invitationsRevoked: Schema.optionalKey(Schema.Int),
  membershipsRemoved: Schema.optionalKey(Schema.Int),
  linksRevoked: Schema.optionalKey(Schema.Int),
  challengesRevoked: Schema.optionalKey(Schema.Int),
  grantsRevoked: Schema.optionalKey(Schema.Int),
  accountId: Schema.optionalKey(Schema.String),
  invitationPurpose: Schema.optionalKey(WsConnectInvitationPurpose),
  enrollmentId: Schema.optionalKey(Schema.String),
  collection: Schema.optionalKey(Schema.Literals(["packages", "revisions", "projects"])),
  packageId: Schema.optionalKey(Schema.String),
  revisionId: Schema.optionalKey(LibraryRevisionId),
  projectId: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(Schema.String),
  revisions: Schema.optionalKey(Schema.Int),
  deduplicatedRevisions: Schema.optionalKey(Schema.Int),
  projects: Schema.optionalKey(Schema.Int),
  placementsUnlinked: Schema.optionalKey(Schema.Int),
});
export type AuditDetails = typeof AuditDetails.Type;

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
    details: jsonb("details").notNull().$type<AuditDetails>(),
  },
  (table) => [
    index("ws_connect_audit_occurred_at").on(table.occurredAt, table.id),
    index("ws_connect_audit_team_occurred_at").on(table.teamId, table.occurredAt, table.id),
  ],
);
