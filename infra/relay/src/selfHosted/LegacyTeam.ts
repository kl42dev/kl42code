import { and, eq, isNull, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";

export const legacyTeam = sql`${wsConnectTeams.legacyDefault}`;
export const activeLegacyTeam = and(legacyTeam, isNull(wsConnectTeams.archivedAt));

// Callers already hold the account lock and trace the authorization decision.
export const lockActiveMembership = Effect.fnUntraced(function* (
  db: RelayDb.RelayDb["Service"],
  userId: string,
  teamId?: string,
) {
  const [team] = yield* db
    .select({ teamId: wsConnectTeams.id, name: wsConnectTeams.name })
    .from(wsConnectTeams)
    .where(
      teamId === undefined
        ? activeLegacyTeam
        : and(eq(wsConnectTeams.id, teamId), isNull(wsConnectTeams.archivedAt)),
    )
    .for("share");
  if (!team) return undefined;
  const [membership] = yield* db
    .select({ role: wsConnectTeamMembers.role })
    .from(wsConnectTeamMembers)
    .where(
      and(eq(wsConnectTeamMembers.teamId, team.teamId), eq(wsConnectTeamMembers.userId, userId)),
    )
    .for("share");
  return membership && { ...team, role: membership.role };
});

export const lockActiveLegacyMembership = Effect.fn("wsConnect.legacyTeam.lockActiveMembership")(
  (db: RelayDb.RelayDb["Service"], userId: string) => lockActiveMembership(db, userId),
);
