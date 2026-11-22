import { and, asc, eq, inArray, ne } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { wsConnectUsers as users } from "../persistence/wsConnectAuthSchema.ts";
import { wsConnectTeamMembers as members } from "../persistence/wsConnectTeamSchema.ts";
import { LocalAuthError } from "./AuthErrors.ts";

// Count-changing writes acquire this lock first in a READ COMMITTED transaction.
export const lockInstallation = Effect.fn("wsConnect.adminGuard.lockInstallation")(function* (
  db: RelayDb.RelayDb["Service"],
) {
  yield* db.$client`SELECT pg_advisory_xact_lock(hashtextextended('ws-connect:administrators', 0))`;
});

const accountColumns = {
  userId: users.userId,
  username: users.username,
  role: users.role,
  enabled: users.enabled,
  legacyTeamJoinOnEnable: users.legacyTeamJoinOnEnable,
};

export type LockedAccount = Pick<typeof users.$inferSelect, keyof typeof accountColumns>;

export const lockAccounts = Effect.fn("wsConnect.adminGuard.lockAccounts")(function* (
  db: RelayDb.RelayDb["Service"],
  ids: ReadonlyArray<string>,
  strength: "share" | "update",
) {
  return yield* db
    .select(accountColumns)
    .from(users)
    .where(inArray(users.userId, ids))
    .orderBy(asc(users.userId))
    .for(strength);
});

export const requireEligibleTeamAdmin = Effect.fn("wsConnect.adminGuard.requireEligibleTeamAdmin")(
  function* (db: RelayDb.RelayDb["Service"], teamId: string, exceptUserId?: string) {
    const [eligible] = yield* db
      .select({ userId: members.userId })
      .from(members)
      .innerJoin(users, eq(members.userId, users.userId))
      .where(
        and(
          eq(members.teamId, teamId),
          eq(members.role, "admin"),
          eq(users.enabled, true),
          exceptUserId === undefined ? undefined : ne(members.userId, exceptUserId),
        ),
      )
      .limit(1);
    if (!eligible) return yield* new LocalAuthError({ code: "last_team_admin" });
  },
);
