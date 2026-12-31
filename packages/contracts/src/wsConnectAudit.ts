import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ConnectRegistryPlacementKind } from "./connectRegistry.ts";
import { LibraryRevisionId } from "./library.ts";
import { TeamHostEnrollmentStatus, TeamHostRelayProfile } from "./teamHostRelay.ts";
import {
  WS_CONNECT_TEAM_PATHS,
  WsConnectDisplayName,
  WsConnectInvitationPurpose,
  WsConnectLibraryDisposition,
  WsConnectRole,
  WsConnectTeamId,
  WsConnectUserId,
} from "./wsConnectAuth.ts";

export const WS_CONNECT_AUDIT_PATHS = {
  team: `${WS_CONNECT_TEAM_PATHS.team}/audit`,
  installation: "/v1/ws-connect/admin/audit",
} as const;

export const WsConnectAuditAction = Schema.Literals([
  "account.bootstrap",
  "account.create",
  "account.activate",
  "account.rename",
  "account.close",
  "account.role",
  "account.status",
  "account.password_change",
  "account.password_reset",
  "account.logout",
  "account.logout_all",
  "account.recover",
  "invitation.issue",
  "invitation.redeem",
  "invitation.revoke",
  "team.create",
  "team.rename",
  "team.archive",
  "team.restore",
  "membership.set",
  "membership.remove",
  "membership.recover",
  "host.start",
  "host.complete",
  "host.disable",
  "host.link_start",
  "host.link_approve",
  "host.link_detach",
  "host.grant_set",
  "library.inspect",
  "library.pull",
  "library.transfer",
  "library.delete",
  "library.revision_remove",
  "library.project_create",
  "library.project_update",
  "library.project_remove",
  "library.placement_set",
  "library.placement_remove",
]);
export type WsConnectAuditAction = typeof WsConnectAuditAction.Type;

export const WsConnectPersonalHostAuditAction = Schema.Literals([
  "personal_host.enrolled",
  "personal_host.disabled",
]);
export type WsConnectPersonalHostAuditAction = typeof WsConnectPersonalHostAuditAction.Type;
export const WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET = "personal_host_enrollment";

export const WsConnectAuditTargetType = Schema.Literals([
  "account",
  "invitation",
  "team",
  "membership",
  "host_enrollment",
  "host_link",
  "host_grant",
  "closed_library",
  "library_revision",
  "library_project",
  "library_placement",
]);
export type WsConnectAuditTargetType = typeof WsConnectAuditTargetType.Type;

export const WsConnectAuditTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u),
  Schema.makeFilter(
    (value) => {
      const second = `${value.slice(0, 19)}.000Z`;
      const parsed = DateTime.make(second);
      return (
        !value.startsWith("0000-") &&
        Option.isSome(parsed) &&
        DateTime.formatIso(parsed.value) === second
      );
    },
    { expected: "a valid UTC timestamp" },
  ),
);

export const WsConnectAuditState = Schema.Struct({
  username: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  role: Schema.optionalKey(WsConnectRole),
  enabled: Schema.optionalKey(Schema.Boolean),
  accountState: Schema.optionalKey(Schema.Literals(["pending", "active", "closed"])),
  libraryDisposition: Schema.optionalKey(WsConnectLibraryDisposition),
  archivedAt: Schema.optionalKey(Schema.NullOr(WsConnectAuditTimestamp)),
  status: Schema.optionalKey(TeamHostEnrollmentStatus),
  profile: Schema.optionalKey(TeamHostRelayProfile),
  approvalId: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.Int),
  version: Schema.optionalKey(Schema.Int),
  kind: Schema.optionalKey(ConnectRegistryPlacementKind),
});

export const WsConnectAuditDetails = Schema.Struct({
  before: Schema.optionalKey(Schema.NullOr(WsConnectAuditState)),
  after: Schema.optionalKey(Schema.NullOr(WsConnectAuditState)),
  sessionsRevoked: Schema.optionalKey(NonNegativeInt),
  invitationsRevoked: Schema.optionalKey(NonNegativeInt),
  membershipsRemoved: Schema.optionalKey(NonNegativeInt),
  linksRevoked: Schema.optionalKey(NonNegativeInt),
  challengesRevoked: Schema.optionalKey(NonNegativeInt),
  grantsRevoked: Schema.optionalKey(NonNegativeInt),
  accountId: Schema.optionalKey(WsConnectUserId),
  invitationPurpose: Schema.optionalKey(WsConnectInvitationPurpose),
  enrollmentId: Schema.optionalKey(Schema.String),
  collection: Schema.optionalKey(
    Schema.Literals(["packages", "revisions", "projects", "transfer_preview"]),
  ),
  packageId: Schema.optionalKey(Schema.String),
  revisionId: Schema.optionalKey(LibraryRevisionId),
  projectId: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(Schema.String),
  revisions: Schema.optionalKey(NonNegativeInt),
  deduplicatedRevisions: Schema.optionalKey(NonNegativeInt),
  projects: Schema.optionalKey(NonNegativeInt),
  placementsUnlinked: Schema.optionalKey(NonNegativeInt),
});
export type WsConnectAuditDetails = typeof WsConnectAuditDetails.Type;

const cursor = Schema.String.check(Schema.isMaxLength(512), Schema.isPattern(/^[A-Za-z0-9_-]+$/u));
const auditAction = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_.]{0,63}$/u));
const auditTarget = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));

export const WsConnectAuditTeamQuery = Schema.Struct({
  cursor: Schema.optionalKey(cursor),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  from: Schema.optionalKey(WsConnectAuditTimestamp),
  to: Schema.optionalKey(WsConnectAuditTimestamp),
  action: Schema.optionalKey(auditAction),
  targetType: Schema.optionalKey(auditTarget),
  targetId: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(255), Schema.isPattern(/^[^\x00]+$/u)),
  ),
  actorId: Schema.optionalKey(Schema.Union([WsConnectUserId, Schema.Literal("system")])),
});

export const WsConnectAuditAdminQuery = Schema.Struct({
  ...WsConnectAuditTeamQuery.fields,
  teamId: Schema.optionalKey(WsConnectTeamId),
});
export type WsConnectAuditAdminQuery = typeof WsConnectAuditAdminQuery.Type;

const WsConnectAuditEntry = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  occurredAt: WsConnectAuditTimestamp,
  actorId: Schema.NullOr(WsConnectUserId),
  actorName: Schema.String,
  actorDisplayName: Schema.optionalKey(WsConnectDisplayName),
  // Allow clients to render events from a newer relay without knowing its new actions or targets.
  action: auditAction,
  teamId: Schema.NullOr(WsConnectTeamId),
  targetType: auditTarget,
  targetId: Schema.String,
  targetDisplayName: Schema.optionalKey(WsConnectDisplayName),
  details: WsConnectAuditDetails,
});
export type WsConnectAuditEntry = typeof WsConnectAuditEntry.Type;

export const WsConnectAuditPage = Schema.Struct({
  events: Schema.Array(WsConnectAuditEntry),
  nextCursor: Schema.NullOr(cursor),
});
export type WsConnectAuditPage = typeof WsConnectAuditPage.Type;
