import {
  type WsConnectAuditAction,
  WsConnectAuditDetails,
  type WsConnectAuditTargetType,
  type WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET,
  type WsConnectPersonalHostAuditAction,
} from "@t3tools/contracts/wsConnectAudit";
import type { WsConnectAccount } from "@t3tools/contracts/wsConnectAuth";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";

import type * as RelayDb from "../db.ts";
import { wsConnectAuditEvents } from "../persistence/wsConnectAuditSchema.ts";

export type AuditEvent = {
  readonly actor: Pick<WsConnectAccount, "userId" | "username"> | null;
  readonly teamId?: string;
  readonly targetId: string;
  readonly targetType: WsConnectAuditTargetType | typeof WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET;
  readonly action: WsConnectAuditAction | WsConnectPersonalHostAuditAction;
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
const AUDIT_PRUNE_MAX_BATCHES = 16;
const AUDIT_PRUNE_COOLDOWN_MS = 24 * 60 * 60 * 1_000;

export type AuditPruneOptions = {
  readonly batchRows?: number;
  readonly maxBatches?: number;
};

export type AuditPrunerOptions = AuditPruneOptions & {
  readonly cooldownMs?: number;
  readonly prune?: Effect.Effect<void, SqlError>;
};

export const auditRetentionCutoff = DateTime.now.pipe(
  Effect.map(DateTime.subtractDuration(AUDIT_RETENTION)),
  Effect.map(DateTime.formatIso),
);

export const pruneExpiredAuditEvents = Effect.fn("wsConnect.audit.prune")(function* (
  db: RelayDb.RelayDb["Service"],
  options?: AuditPruneOptions,
) {
  const batchRows = options?.batchRows ?? AUDIT_PRUNE_BATCH_ROWS;
  const maxBatches = options?.maxBatches ?? AUDIT_PRUNE_MAX_BATCHES;
  const cutoff = yield* auditRetentionCutoff;
  // Call outside a transaction so each batch releases its locks before the next starts.
  for (let batches = 0; batches < maxBatches; batches += 1) {
    if (batches > 0) yield* Effect.yieldNow;
    const [batch] = yield* db.$client<{ readonly removed: number }>`
      WITH pruned AS (
        DELETE FROM ws_connect_audit_events
        WHERE id IN (
          SELECT id FROM ws_connect_audit_events
          WHERE occurred_at < ${cutoff}::timestamptz
          ORDER BY occurred_at, id
          LIMIT ${batchRows}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING 1
      )
      SELECT count(*)::integer AS removed FROM pruned
    `;
    if (batch?.removed !== batchRows) return;
  }
});

export const makeAuditPruner = Effect.fn("wsConnect.audit.makePruner")(function* (
  db: RelayDb.RelayDb["Service"],
  options?: AuditPrunerOptions,
) {
  const scope = yield* Effect.scope;
  const cooldownMs = options?.cooldownMs ?? AUDIT_PRUNE_COOLDOWN_MS;
  const runPrune = (options?.prune ?? pruneExpiredAuditEvents(db, options)).pipe(
    Effect.catch(() => Effect.logError("WS Connect audit cleanup failed")),
  );
  let inFlight = false;
  let active: Fiber.Fiber<void> | null = null;
  let lastStartedAtMs: number | null = null;

  const start = Effect.fn("wsConnect.audit.startPrune")(function* (
    mode: "startup" | "activity" = "activity",
  ) {
    if (inFlight) return false;
    const now = yield* Clock.currentTimeMillis;
    if (
      mode === "activity" &&
      lastStartedAtMs !== null &&
      now >= lastStartedAtMs &&
      now - lastStartedAtMs < cooldownMs
    ) {
      return false;
    }
    inFlight = true;
    lastStartedAtMs = now;
    const fiber: Fiber.Fiber<void> = yield* runPrune.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlight = false;
          if (active === fiber) active = null;
        }),
      ),
      Effect.forkIn(scope),
    );
    if (fiber.pollUnsafe() !== undefined) {
      inFlight = false;
      return false;
    }
    if (inFlight) active = fiber;
    return true;
  });

  const awaitIdle = Effect.suspend(() => {
    const current = active;
    return current ? Fiber.await(current).pipe(Effect.asVoid) : Effect.void;
  });

  return { start, awaitIdle };
});
