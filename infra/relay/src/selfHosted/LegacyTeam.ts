import { and, eq, isNull, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";
import { lockAccounts } from "./AdminGuard.ts";

export const legacyTeam = sql`${wsConnectTeams.legacyDefault}`;
export const activeLegacyTeam = and(legacyTeam, isNull(wsConnectTeams.archivedAt));

// The caller already holds the account lock before taking team and membership locks.
export const lockActiveLegacyMembership = Effect.fn("wsConnect.legacyTeam.lockActiveMembership")(
  function* (db: RelayDb.RelayDb["Service"], userId: string) {
    const [team] = yield* db
      .select({ teamId: wsConnectTeams.id })
      .from(wsConnectTeams)
      .where(activeLegacyTeam)
      .for("share");
    if (!team) return undefined;
    const [membership] = yield* db
      .select({ teamId: wsConnectTeamMembers.teamId, role: wsConnectTeamMembers.role })
      .from(wsConnectTeamMembers)
      .where(
        and(eq(wsConnectTeamMembers.teamId, team.teamId), eq(wsConnectTeamMembers.userId, userId)),
      )
      .for("share");
    return membership;
  },
);

export const findActiveMembership = Effect.fn("wsConnect.legacyTeam.findActiveMembership")(
  function* (db: RelayDb.RelayDb["Service"], userId: string) {
    const [account] = yield* lockAccounts(db, [userId], "share");
    if (!account?.enabled) return undefined;
    const membership = yield* lockActiveLegacyMembership(db, userId);
    return membership && { ...membership, username: account.username };
  },
);
