import type { WsConnectVaultAuditPage } from "@t3tools/contracts/wsConnectVault";
import { and, desc, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsVaultAuditEvents } from "../persistence/wsConnectVaultSchema.ts";
import { makeAuditPruner, type AuditPruneOptions } from "./AuditRecord.ts";
import type { VaultSpaceScope } from "./VaultAuthority.ts";

export class VaultAuditError extends Schema.TaggedError<VaultAuditError>()("VaultAuditError", {
  message: Schema.String,
}) {}

export function isOperatorLabel(label: string): boolean {
  const bytes = new TextEncoder().encode(label).byteLength;
  return bytes <= 64 && label.trim().length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(label);
}

export const appendInstallationEvent = Effect.fn("wsConnect.vaultAudit.appendInstallationEvent")(
  function* (
    event: { readonly operatorLabel: string } & (
      | { readonly action: "team_recover"; readonly teamId: string; readonly subjectUserId: string }
      | { readonly action: "recover_account"; readonly subjectUserId: string }
      | {
          readonly action: Exclude<
            typeof wsVaultAuditEvents.$inferInsert.action,
            "team_recover" | "recover_account"
          >;
        }
    ),
  ) {
    if (!isOperatorLabel(event.operatorLabel)) {
      return yield* new VaultAuditError({
        message:
          "Use a nonblank operator label of at most 64 UTF-8 bytes with printable characters.",
      });
    }
    const db = yield* RelayDb.RelayDb;
    yield* db.insert(wsVaultAuditEvents).values({ ...event, visibility: "installation" });
  },
);

export const appendRecoveryFence = appendInstallationEvent({
  action: "recovery_fence",
  operatorLabel: "ws-connect-backup",
});

type ItemAudit = {
  readonly action: "create" | "edit" | "archive" | "restore" | "delete" | "reveal";
  readonly itemId: string;
  readonly version: number;
};

export const appendItemEvent = Effect.fn("wsConnect.vaultAudit.appendItemEvent")(function* (
  scope: VaultSpaceScope,
  actorUserId: string,
  event: ItemAudit,
) {
  const db = yield* RelayDb.RelayDb;
  yield* db.insert(wsVaultAuditEvents).values({
    visibility: scope.kind,
    spaceId: scope.spaceId,
    ownerUserId: scope.kind === "private" ? scope.ownerUserId : null,
    teamId: scope.kind === "team" ? scope.teamId : null,
    actorUserId,
    action: event.action,
    itemId: event.itemId,
    version: event.version,
  });
});

const audit = wsVaultAuditEvents;
const retentionHours = 365 * 24;

export const readAuditPage = Effect.fn("wsConnect.vaultAudit.read")(function* (
  scope: VaultSpaceScope | { readonly kind: "installation" },
  limit: number,
  beforeEventId: string | undefined,
) {
  const db = yield* RelayDb.RelayDb;
  const scopeFilter =
    scope.kind === "installation"
      ? eq(audit.visibility, "installation")
      : and(
          eq(audit.visibility, scope.kind),
          eq(audit.spaceId, scope.spaceId),
          scope.kind === "private"
            ? eq(audit.ownerUserId, scope.ownerUserId)
            : eq(audit.teamId, scope.teamId),
        );
  const rows = yield* db
    .select({
      id: sql<string>`${audit.eventId}::text`,
      time: sql<string>`to_char(${audit.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      action: audit.action,
      actorUserId: audit.actorUserId,
      operatorLabel: audit.operatorLabel,
      subjectUserId: audit.subjectUserId,
      itemId: audit.itemId,
      version: audit.version,
    })
    .from(audit)
    .where(
      and(
        scopeFilter,
        sql`${audit.occurredAt} >= statement_timestamp() - ${retentionHours}::integer * interval '1 hour'`,
        beforeEventId === undefined ? undefined : sql`${audit.eventId} < ${beforeEventId}::bigint`,
      ),
    )
    .orderBy(desc(audit.eventId))
    .limit(limit + 1);

  const events: Array<WsConnectVaultAuditPage["events"][number]> = [];
  for (const row of rows.slice(0, limit)) {
    const event = {
      id: row.id,
      time: row.time,
      action: row.action,
      ...(row.actorUserId === null ? {} : { actorUserId: row.actorUserId }),
      ...(row.operatorLabel === null ? {} : { operatorLabel: row.operatorLabel }),
    };
    if (scope.kind === "installation") {
      events.push({
        ...event,
        ...(row.subjectUserId === null ? {} : { subjectUserId: row.subjectUserId }),
      });
    } else {
      events.push({
        ...event,
        ...(row.itemId === null || row.version === null
          ? {}
          : { itemId: row.itemId, version: row.version }),
      });
    }
  }
  return { events, hasMore: rows.length > limit };
});

export const pruneExpiredVaultAuditEvents = Effect.fn("wsConnect.vaultAudit.prune")(function* (
  db: RelayDb.RelayDb["Service"],
  options?: AuditPruneOptions,
) {
  const batchRows = options?.batchRows ?? 4_096;
  const maxBatches = options?.maxBatches ?? 16;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const [pruned] = yield* db.$client<{ readonly removed: number }>`
      WITH pruned AS (
        DELETE FROM ws_vault_audit_events
        WHERE event_id IN (
          SELECT event_id FROM ws_vault_audit_events
          WHERE occurred_at < statement_timestamp() - ${retentionHours}::integer * interval '1 hour'
          ORDER BY occurred_at, event_id
          LIMIT ${batchRows}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING 1
      )
      SELECT count(*)::integer AS removed FROM pruned
    `;
    if (pruned?.removed !== batchRows) return;
  }
});

export const makeVaultAuditPruner = (db: RelayDb.RelayDb["Service"]) =>
  makeAuditPruner(db, { prune: pruneExpiredVaultAuditEvents(db) });
