import {
  type WsConnectAuditAction,
  WsConnectAuditDetails,
  type WsConnectAuditTargetType,
} from "@t3tools/contracts/wsConnectAudit";
import type { WsConnectAccount } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as RelayDb from "../db.ts";
import { wsConnectAuditEvents } from "../persistence/wsConnectAuditSchema.ts";

export type AuditEvent = {
  readonly actor: Pick<WsConnectAccount, "userId" | "username"> | null;
  readonly teamId?: string;
  readonly targetId: string;
  readonly targetType: WsConnectAuditTargetType;
  readonly action: WsConnectAuditAction;
  readonly details?: WsConnectAuditDetails;
};

const decodeDetails = Schema.decodeUnknownEffect(WsConnectAuditDetails);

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
