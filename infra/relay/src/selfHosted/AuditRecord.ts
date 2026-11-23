import {
  type WsConnectAuditAction,
  WsConnectAuditDetails,
  type WsConnectAuditTargetType,
} from "@t3tools/contracts/wsConnectAudit";
import type { WsConnectAccount } from "@t3tools/contracts/wsConnectAuth";
import * as DateTime from "effect/DateTime";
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

// ADR 0009: Several teams; a person in many; a host in many; closed accounts keep their library.
const AUDIT_RETENTION = "365 days";
const AUDIT_PRUNE_BATCH_ROWS = 4_096;

export const auditRetentionCutoff = DateTime.now.pipe(
  Effect.map(DateTime.subtractDuration(AUDIT_RETENTION)),
  Effect.map(DateTime.formatIso),
);

export const pruneExpiredAuditEvents = Effect.fn("wsConnect.audit.prune")(function* (
  db: RelayDb.RelayDb["Service"],
) {
  const cutoff = yield* auditRetentionCutoff;
  // Call outside a transaction so each batch releases its locks before the next starts.
  while (true) {
    const [batch] = yield* db.$client<{ readonly removed: number }>`
      WITH pruned AS (
        DELETE FROM ws_connect_audit_events
        WHERE id IN (
          SELECT id FROM ws_connect_audit_events
          WHERE occurred_at < ${cutoff}::timestamptz
          ORDER BY occurred_at, id
          LIMIT ${AUDIT_PRUNE_BATCH_ROWS}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING 1
      )
      SELECT count(*)::integer AS removed FROM pruned
    `;
    if (batch?.removed !== AUDIT_PRUNE_BATCH_ROWS) return;
  }
});
