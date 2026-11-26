import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { wsConnectUsers as users } from "../persistence/wsConnectAuthSchema.ts";
import {
  wsConnectTeamMembers as members,
  wsConnectTeams as teams,
} from "../persistence/wsConnectTeamSchema.ts";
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
  displayName: users.displayName,
  role: users.role,
  enabled: users.enabled,
  state: users.state,
  closedAt: users.closedAt,
  libraryDisposition: users.libraryDisposition,
  legacyTeamJoinOnEnable: users.legacyTeamJoinOnEnable,
};

export type LockedAccount = Pick<typeof users.$inferSelect, keyof typeof accountColumns>;

export const requireInstallationAdmin = (account: Pick<LockedAccount, "role">) =>
  account.role === "admin"
    ? Effect.void
    : Effect.fail(new LocalAuthError({ code: "admin_required" }));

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
          eq(users.state, "active"),
          exceptUserId === undefined ? undefined : ne(members.userId, exceptUserId),
        ),
      )
      .limit(1);
    if (!eligible) return yield* new LocalAuthError({ code: "last_team_admin" });
  },
);

export const requireOtherInstallationAdmin = Effect.fn(
  "wsConnect.adminGuard.requireOtherInstallationAdmin",
)(function* (db: RelayDb.RelayDb["Service"], userId: string) {
  const [eligible] = yield* db
    .select({ userId: users.userId })
    .from(users)
    .where(
      and(
        eq(users.role, "admin"),
        eq(users.enabled, true),
        eq(users.state, "active"),
        ne(users.userId, userId),
      ),
    )
    .limit(1);
  if (!eligible) return yield* new LocalAuthError({ code: "last_installation_admin" });
});

// Disabling or closing an account must preserve both counts under the installation and account locks.
export const requireAccountCanLoseAdminAccess = Effect.fn(
  "wsConnect.adminGuard.requireAccountCanLoseAdminAccess",
)(function* (
  db: RelayDb.RelayDb["Service"],
  account: Pick<LockedAccount, "userId" | "enabled" | "role" | "state">,
) {
  if (!account.enabled || account.state !== "active") return;
  if (account.role === "admin") yield* requireOtherInstallationAdmin(db, account.userId);
  const affected = yield* db
    .select({ teamId: teams.id })
    .from(teams)
    .innerJoin(members, eq(teams.id, members.teamId))
    .where(
      and(isNull(teams.archivedAt), eq(members.userId, account.userId), eq(members.role, "admin")),
    )
    .orderBy(asc(teams.id))
    .for("update", { of: teams });
  yield* Effect.forEach(
    affected,
    ({ teamId }) => requireEligibleTeamAdmin(db, teamId, account.userId),
    { discard: true },
  );
});
