import { and, eq, isNull, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { wsConnectUsers } from "../persistence/wsConnectAuthSchema.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";

export const legacyTeam = sql`${wsConnectTeams.legacyDefault}`;
export const activeLegacyTeam = and(legacyTeam, isNull(wsConnectTeams.archivedAt));

export const findActiveMembership = Effect.fn("wsConnect.legacyTeam.findActiveMembership")(
  function* (db: RelayDb.RelayDb["Service"], userId: string) {
    const [membership] = yield* db
      .select({ teamId: wsConnectTeams.id, role: wsConnectTeamMembers.role })
      .from(wsConnectTeams)
      .innerJoin(wsConnectTeamMembers, eq(wsConnectTeams.id, wsConnectTeamMembers.teamId))
      .innerJoin(wsConnectUsers, eq(wsConnectTeamMembers.userId, wsConnectUsers.userId))
      .where(
        and(activeLegacyTeam, eq(wsConnectUsers.userId, userId), eq(wsConnectUsers.enabled, true)),
      )
      .for("share");
    return membership;
  },
);
