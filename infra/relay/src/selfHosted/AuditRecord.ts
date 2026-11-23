import type { WsConnectAccount } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as RelayDb from "../db.ts";
import { AuditDetails, wsConnectAuditEvents } from "../persistence/wsConnectAuditSchema.ts";

export type AuditEvent = {
  readonly actor: Pick<WsConnectAccount, "userId" | "username"> | null;
  readonly teamId?: string;
  readonly targetId: string;
  readonly targetType:
    | "account"
    | "invitation"
    | "team"
    | "membership"
    | "host_enrollment"
    | "host_link"
    | "host_grant"
    | "closed_library"
    | "library_revision"
    | "library_project"
    | "library_placement";
  readonly action:
    | "account.bootstrap"
    | "account.create"
    | "account.activate"
    | "account.rename"
    | "account.close"
    | "account.role"
    | "account.status"
    | "account.password_change"
    | "account.password_reset"
    | "account.logout_all"
    | "account.recover"
    | "invitation.issue"
    | "invitation.redeem"
    | "invitation.revoke"
    | "team.create"
    | "team.rename"
    | "team.archive"
    | "team.restore"
    | "membership.set"
    | "membership.remove"
    | "membership.recover"
    | "host.start"
    | "host.complete"
    | "host.disable"
    | "host.link_start"
    | "host.link_approve"
    | "host.link_detach"
    | "host.grant_set"
    | "host.assertion_issue"
    | "library.inspect"
    | "library.pull"
    | "library.transfer"
    | "library.delete"
    | "library.revision_remove"
    | "library.project_create"
    | "library.project_update"
    | "library.project_remove"
    | "library.placement_set"
    | "library.placement_remove";
  readonly details?: AuditDetails;
};

const decodeDetails = Schema.decodeUnknownEffect(AuditDetails);

// Audit rows must commit in the transaction that authorizes and performs the operation.
export const appendAuditEvent = Effect.fn("wsConnect.audit.append")(function* (
  db: RelayDb.RelayDb["Service"],
  { actor, teamId, details, ...event }: AuditEvent,
) {
  yield* db.insert(wsConnectAuditEvents).values({
    ...event,
    actorId: actor?.userId ?? null,
    actorName: actor?.username ?? "local operator",
    teamId: teamId ?? null,
    details: yield* decodeDetails(details ?? {}),
  });
});
