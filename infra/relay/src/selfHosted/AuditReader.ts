// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cursor binding uses a SHA-256 digest of the canonical filter set.
import * as NodeCrypto from "node:crypto";

import {
  type WsConnectAuditAdminQuery,
  type WsConnectAuditEntry,
  type WsConnectAuditPage,
  WsConnectAuditTimestamp,
} from "@t3tools/contracts/wsConnectAudit";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsConnectAuditEvents as audit } from "../persistence/wsConnectAuditSchema.ts";
import { wsConnectUsers as accounts } from "../persistence/wsConnectAuthSchema.ts";
import { requireInstallationAdmin } from "./AdminGuard.ts";
import { readAuditDetails, readTransferReceipt, teamAuditActions } from "./auditReadPolicy.ts";
import { auditRetentionCutoff } from "./AuditRecord.ts";
import { type Failure, LocalAuthError, persisted } from "./AuthErrors.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";

export class AuditReader extends Context.Service<
  AuditReader,
  {
    readonly list: (
      token: Redacted.Redacted<string>,
      teamId: string | undefined,
      query: WsConnectAuditAdminQuery,
    ) => Effect.Effect<WsConnectAuditPage, Failure>;
  }
>()("t3code-relay/selfHosted/AuditReader") {}

const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        occurredAt: WsConnectAuditTimestamp,
        id: Schema.String.check(Schema.isUUID(4)),
        scope: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
      }),
    ),
  ),
);
const decodeCursor = Schema.decodeUnknownOption(Cursor, { onExcessProperty: "error" });
const encodeCursor = Schema.encodeSync(Cursor);
const targetAccount = alias(accounts, "target_account");

const normalizedTime = (value: string) =>
  `${value.slice(0, 19)}.${value.slice(20, -1).padEnd(6, "0")}Z`;

const cursorScope = (teamId: string | undefined, query: WsConnectAuditAdminQuery) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        teamId ?? null,
        query.teamId?.toLowerCase() ?? null,
        query.from === undefined ? null : normalizedTime(query.from),
        query.to === undefined ? null : normalizedTime(query.to),
        query.action ?? null,
        query.targetType ?? null,
        query.targetId ?? null,
        query.actorId === undefined
          ? null
          : query.actorId === "system"
            ? "system"
            : query.actorId.toLowerCase(),
      ]),
    )
    .digest("base64url");

const isDestination = (
  teamId: string | undefined,
  action: string,
  targetType: string,
): teamId is string =>
  teamId !== undefined && action === "library.transfer" && targetType === "closed_library";

const matchesTarget = (
  { targetId, targetType }: WsConnectAuditAdminQuery,
  teamId: string | undefined,
) => {
  const storedTarget = and(
    targetId === undefined ? undefined : eq(audit.targetId, targetId),
    targetType === undefined ? undefined : eq(audit.targetType, targetType),
  );
  if (teamId === undefined) return storedTarget;
  const matchesDestination =
    (targetType === undefined || targetType === "team") &&
    (targetId === undefined || targetId === teamId);
  return or(
    and(
      inArray(audit.action, teamAuditActions),
      ne(audit.targetType, "closed_library"),
      storedTarget,
    ),
    matchesDestination
      ? and(eq(audit.action, "library.transfer"), eq(audit.targetType, "closed_library"))
      : undefined,
  );
};

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  const teams = yield* Teams.Teams;

  const list = Effect.fn("wsConnect.audit.list")(
    function* (
      token: Redacted.Redacted<string>,
      requestedTeamId: string | undefined,
      query: WsConnectAuditAdminQuery,
    ) {
      const teamId = requestedTeamId?.toLowerCase();
      // Authority and records share an MVCC snapshot without locking account, team or audit rows.
      yield* db.$client`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      const { account } = yield* auth.session(token);
      if (teamId === undefined) yield* requireInstallationAdmin(account);
      else yield* teams.authorizeAdminRead(account, teamId);

      const { from, to, action, limit = 50, actorId } = query;
      const scope = cursorScope(teamId, query);
      const cursor =
        query.cursor === undefined ? undefined : Option.getOrUndefined(decodeCursor(query.cursor));
      if (
        (query.cursor !== undefined && cursor?.scope !== scope) ||
        (from !== undefined && to !== undefined && normalizedTime(from) >= normalizedTime(to))
      ) {
        return yield* new LocalAuthError({ code: "invalid_input" });
      }
      const filterTeamId = teamId ?? query.teamId;
      const cutoff = yield* auditRetentionCutoff;
      const rows = yield* db
        .select({
          id: audit.id,
          occurredAt: sql<string>`to_char(${audit.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          actorId: audit.actorId,
          actorName: audit.actorName,
          actorDisplayName: accounts.displayName,
          action: audit.action,
          teamId: audit.teamId,
          targetType: audit.targetType,
          targetId: audit.targetId,
          targetDisplayName: targetAccount.displayName,
          details: audit.details,
        })
        .from(audit)
        .leftJoin(accounts, eq(audit.actorId, accounts.userId))
        .leftJoin(
          targetAccount,
          and(
            eq(audit.targetType, "account"),
            eq(audit.targetId, sql`${targetAccount.userId}::text`),
          ),
        )
        .where(
          and(
            sql`${audit.occurredAt} >= ${cutoff}::timestamptz`,
            filterTeamId === undefined ? undefined : eq(audit.teamId, filterTeamId),
            from === undefined ? undefined : sql`${audit.occurredAt} >= ${from}::timestamptz`,
            to === undefined ? undefined : sql`${audit.occurredAt} < ${to}::timestamptz`,
            action === undefined ? undefined : eq(audit.action, action),
            matchesTarget(query, teamId),
            actorId === "system"
              ? isNull(audit.actorId)
              : actorId === undefined
                ? undefined
                : eq(audit.actorId, actorId),
            cursor === undefined
              ? undefined
              : sql`(${audit.occurredAt}, ${audit.id}) < (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)`,
          ),
        )
        .orderBy(desc(audit.occurredAt), desc(audit.id))
        .limit(limit + 1);
      const events = rows
        .slice(0, limit)
        .map(({ actorDisplayName, targetDisplayName, ...row }): WsConnectAuditEntry => {
          const details = readAuditDetails(row.action, row.details);
          const event = {
            ...row,
            ...(actorDisplayName === null ? {} : { actorDisplayName }),
          };
          if (isDestination(teamId, row.action, row.targetType)) {
            return {
              ...event,
              targetType: "team",
              targetId: teamId,
              details: readTransferReceipt(details),
            };
          }
          return {
            ...event,
            details,
            ...(targetDisplayName !== null && (details.after?.username ?? details.before?.username)
              ? { targetDisplayName }
              : {}),
          };
        });
      const last = events.at(-1);
      return {
        events,
        nextCursor:
          last && rows.length > limit
            ? encodeCursor({ occurredAt: last.occurredAt, id: last.id, scope })
            : null,
      };
    },
    db.$client.withTransaction,
    persisted("listAuditEvents"),
  );

  return AuditReader.of({ list });
});

export const layer = Layer.effect(AuditReader, make).pipe(Layer.provide(Teams.layer));
