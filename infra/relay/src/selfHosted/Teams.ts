import {
  type WsConnectAccount,
  type WsConnectCreateTeamRequest,
  type WsConnectMyTeam,
  type WsConnectPutTeamMemberRequest,
  type WsConnectTeam,
  type WsConnectTeamAccount,
  type WsConnectTeamMember,
  type WsConnectTeamRole,
} from "@t3tools/contracts/wsConnectAuth";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import * as RelayDb from "../db.ts";
import { wsConnectUsers as users } from "../persistence/wsConnectAuthSchema.ts";
import {
  wsConnectTeamMembers as members,
  wsConnectTeams as teams,
} from "../persistence/wsConnectTeamSchema.ts";
import { wsTeamHostGrants } from "../persistence/wsTeamHostSchema.ts";
import { revokeTeamHostGrants } from "../team-hosts/revokeTeamHostGrants.ts";
import { requireEligibleTeamAdmin, requireInstallationAdmin } from "./AdminGuard.ts";
import { type Failure, LocalAuthError, persisted } from "./AuthErrors.ts";
import { appendAuditEvent, type AuditEvent } from "./AuditRecord.ts";
import { activeLegacyTeam } from "./LegacyTeam.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { decideRosterWrite } from "./VaultAuthority.ts";

type Bearer = Redacted.Redacted<string>;
type TeamActor = Pick<WsConnectAccount, "userId" | "role">;
type TeamWrite = "rename" | "roster";
type TeamRow = typeof teams.$inferSelect;
const teamView = (row: TeamRow): WsConnectTeam => ({
  ...row,
  archivedAt: row.archivedAt?.toISOString() ?? null,
});

export class Teams extends Context.Service<
  Teams,
  {
    readonly listMyTeams: (token: Bearer) => Effect.Effect<ReadonlyArray<WsConnectMyTeam>, Failure>;
    readonly listAdminTeams: (
      token: Bearer,
    ) => Effect.Effect<ReadonlyArray<WsConnectTeam>, Failure>;
    readonly createTeam: (
      token: Bearer,
      input: WsConnectCreateTeamRequest,
    ) => Effect.Effect<WsConnectTeam, Failure>;
    readonly setArchived: (
      token: Bearer,
      teamId: string,
      archived: boolean,
    ) => Effect.Effect<WsConnectTeam, Failure>;
    readonly authorizeAdminRead: (actor: TeamActor, teamId: string) => Effect.Effect<void, Failure>;
    readonly authorizeWrite: (
      token: Bearer,
      teamId: string,
      operation: TeamWrite,
    ) => Effect.Effect<void, Failure>;
    readonly rename: (
      token: Bearer,
      teamId: string,
      name: string,
    ) => Effect.Effect<WsConnectTeam, Failure>;
    readonly listMembers: (
      token: Bearer,
      teamId: string,
    ) => Effect.Effect<ReadonlyArray<WsConnectTeamMember>, Failure>;
    readonly listAccounts: (
      token: Bearer,
      teamId: string,
    ) => Effect.Effect<ReadonlyArray<WsConnectTeamAccount>, Failure>;
    readonly putMember: (
      token: Bearer,
      teamId: string,
      userId: string,
      input: WsConnectPutTeamMemberRequest,
    ) => Effect.Effect<WsConnectTeamMember, Failure>;
    readonly removeMember: (
      token: Bearer,
      teamId: string,
      userId: string,
    ) => Effect.Effect<void, Failure>;
  }
>()("t3code-relay/selfHosted/Teams") {}

const memberKey = (teamId: string, userId: string) =>
  and(eq(members.teamId, teamId), eq(members.userId, userId));

const storeMemberRole = Effect.fn("wsConnect.teams.storeMemberRole")(function* (
  db: RelayDb.RelayDb["Service"],
  teamId: string,
  userId: string,
  role: WsConnectTeamRole,
) {
  yield* db
    .insert(members)
    .values({ teamId, userId, role })
    .onConflictDoUpdate({
      target: [members.teamId, members.userId],
      set: { role },
    });
});

const disableMemberGrants = Effect.fn("wsConnect.teams.disableMemberGrants")(function* (
  db: RelayDb.RelayDb["Service"],
  teamId: string,
  userId: string,
) {
  const [revoked] = yield* db.$client<{ readonly count: number }>`
    WITH revoked AS (
      UPDATE ws_team_host_grants SET enabled = false, version = version + 1
      WHERE team_id = ${teamId} AND account_id = ${userId} AND enabled
      RETURNING 1
    )
    SELECT count(*)::integer AS count FROM revoked
  `;
  return revoked?.count ?? 0;
});

const storeArchived = Effect.fn("wsConnect.teams.storeArchived")(function* (
  db: RelayDb.RelayDb["Service"],
  teamId: string,
  archived: boolean,
) {
  const [updated] = yield* db
    .update(teams)
    .set({ archivedAt: archived ? sql`statement_timestamp()` : null })
    .where(eq(teams.id, teamId))
    .returning();
  return updated;
});

export const joinLegacyTeam = Effect.fn("wsConnect.auth.joinLegacyTeam")(function* (
  db: RelayDb.RelayDb["Service"],
  account: Pick<WsConnectAccount, "userId" | "role">,
  actor: AuditEvent["actor"],
) {
  const [team] = yield* db
    .select({ id: teams.id })
    .from(teams)
    .where(activeLegacyTeam)
    .for("share");
  if (!team) return false;
  const [joined] = yield* db
    .insert(members)
    .values({ teamId: team.id, userId: account.userId, role: account.role })
    .onConflictDoNothing()
    .returning({ teamId: members.teamId });
  if (joined) {
    yield* appendAuditEvent(db, {
      actor,
      action: "membership.set",
      teamId: joined.teamId,
      targetType: "membership",
      targetId: account.userId,
      details: { before: null, after: { role: account.role } },
    });
  }
  return true;
});

export const lockAccountMemberships = Effect.fn("wsConnect.teams.lockAccountMemberships")(
  function* (userId: string) {
    const db = yield* RelayDb.RelayDb;
    yield* db
      .select({ id: teams.id })
      .from(teams)
      .innerJoin(members, eq(members.teamId, teams.id))
      .where(eq(members.userId, userId))
      .orderBy(teams.id)
      .for("update", { of: teams });
    yield* db
      .select({ teamId: members.teamId })
      .from(members)
      .where(eq(members.userId, userId))
      .orderBy(members.teamId)
      .for("update");
  },
);

export const removeAccountMemberships = Effect.fn("wsConnect.teams.removeAccountMemberships")(
  function* (userId: string) {
    const db = yield* RelayDb.RelayDb;
    const removed = yield* db
      .delete(members)
      .where(eq(members.userId, userId))
      .returning({ teamId: members.teamId });
    return removed.length;
  },
);

export const recoverMember = Effect.fn("wsConnect.teams.recoverMember")(function* (
  teamId: string,
  userId: string,
  role: WsConnectTeamRole,
) {
  const db = yield* RelayDb.RelayDb;
  const [team] = yield* db.select().from(teams).where(eq(teams.id, teamId)).for("update");
  if (!team) return yield* new LocalAuthError({ code: "team_not_found" });
  const [current] = yield* db.select().from(members).where(memberKey(teamId, userId)).for("update");
  if (current?.role === role) return false;
  if (current?.role === "admin" && role === "member") {
    yield* requireEligibleTeamAdmin(db, teamId, userId);
  }
  yield* storeMemberRole(db, teamId, userId, role);
  yield* appendAuditEvent(db, {
    actor: null,
    teamId,
    action: "membership.recover",
    targetType: "membership",
    targetId: userId,
    details: { before: current ? { role: current.role } : null, after: { role } },
  });
  return true;
});

export const lockRecoveryRosters = Effect.fn("wsConnect.teams.lockRecoveryRosters")(function* () {
  const db = yield* RelayDb.RelayDb;
  const teamRows = yield* db.select().from(teams).orderBy(teams.id).for("update");
  const memberRows = yield* db
    .select()
    .from(members)
    .orderBy(members.teamId, members.userId)
    .for("update");
  const byTeam = new Map<string, Array<{ userId: string; role: WsConnectTeamRole }>>();
  for (const { teamId, userId, role } of memberRows) {
    const roster = byTeam.get(teamId) ?? [];
    roster.push({ userId, role });
    byTeam.set(teamId, roster);
  }
  return teamRows.map((row) => ({
    teamId: row.id,
    archived: row.archivedAt !== null,
    legacyDefault: row.legacyDefault,
    members: byTeam.get(row.id) ?? [],
  }));
});

export interface RecoveryRosterChange {
  readonly teamId: string;
  readonly archived: boolean | null;
  readonly putMembers: ReadonlyArray<{ readonly userId: string; readonly role: WsConnectTeamRole }>;
  readonly removeMembers: ReadonlyArray<string>;
}

const revokeTeamHostAccess = Effect.fn("wsConnect.teams.revokeTeamHostAccess")(function* (
  db: RelayDb.RelayDb["Service"],
  { id, legacyDefault }: Pick<TeamRow, "id" | "legacyDefault">,
) {
  const [challenges] = yield* db.$client<{ readonly count: number }>`
      WITH revoked AS (DELETE FROM ws_team_host_link_challenges WHERE team_id = ${id} RETURNING 1)
      SELECT count(*)::integer AS count FROM revoked
    `;
  const grantsRevoked = yield* revokeTeamHostGrants(db, eq(wsTeamHostGrants.teamId, id));
  // Keep the first-team anchor marker for the legacy enrollment and grant workflow.
  const [links] = yield* db.$client<{ readonly count: number }>`
      WITH revoked AS (
        DELETE FROM ws_team_host_enrollment_teams AS link
        USING ws_team_host_enrollments AS enrollment
        WHERE link.enrollment_id = enrollment.enrollment_id AND link.team_id = ${id}
          AND (NOT ${legacyDefault} OR link.team_id <> enrollment.anchor_team_id)
        RETURNING 1
      )
      SELECT count(*)::integer AS count FROM revoked
    `;
  return {
    grantsRevoked,
    linksRevoked: links?.count ?? 0,
    challengesRevoked: challenges?.count ?? 0,
  };
});

export const applyRecoveryRosters = Effect.fn("wsConnect.teams.applyRecoveryRosters")(function* (
  changes: ReadonlyArray<RecoveryRosterChange>,
  locked: ReadonlyArray<{ readonly teamId: string; readonly legacyDefault: boolean }>,
) {
  const db = yield* RelayDb.RelayDb;
  const legacyTeamId = locked.find(({ legacyDefault }) => legacyDefault)?.teamId;
  for (const { teamId, archived, putMembers, removeMembers } of changes) {
    for (const userId of removeMembers) {
      yield* db.delete(members).where(memberKey(teamId, userId));
      yield* disableMemberGrants(db, teamId, userId);
    }
    for (const { userId, role } of putMembers) {
      yield* storeMemberRole(db, teamId, userId, role);
    }
    if (archived !== null) {
      if (archived)
        yield* revokeTeamHostAccess(db, { id: teamId, legacyDefault: teamId === legacyTeamId });
      yield* storeArchived(db, teamId, archived);
    }
  }
});

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;

  const getTeam = Effect.fn("wsConnect.teams.getTeam")(function* (
    teamId: string,
    lock?: "share" | "update",
  ) {
    const query = db.select().from(teams).where(eq(teams.id, teamId));
    const [team] = yield* lock === undefined ? query : query.for(lock);
    if (!team) return yield* new LocalAuthError({ code: "team_not_found" });
    return team;
  });

  const membership = Effect.fn("wsConnect.teams.membership")(function* (
    teamId: string,
    userId: string,
  ) {
    const [row] = yield* db.select().from(members).where(memberKey(teamId, userId));
    return row;
  });

  const requireTeamAdmin = Effect.fn("wsConnect.teams.requireTeamAdmin")(function* (
    teamId: string,
    actor: TeamActor,
    lock?: "share" | "update",
  ) {
    const team = yield* getTeam(teamId, lock);
    if (team.archivedAt) return yield* new LocalAuthError({ code: "team_not_found" });
    const caller = yield* membership(teamId, actor.userId);
    const decision = decideRosterWrite(actor.role, { kind: "team_role", role: caller?.role });
    if (decision.kind === "refuse") return yield* new LocalAuthError({ code: decision.code });
    return team;
  });

  const authorizeAdminRead = Effect.fn("wsConnect.teams.authorizeAdminRead")(
    (actor: TeamActor, teamId: string) => requireTeamAdmin(teamId, actor),
    Effect.asVoid,
    persisted("authorizeTeamAdminRead"),
  );

  const authorizeWrite = Effect.fn("wsConnect.teams.authorizeWrite")(
    (token: Bearer, teamId: string, operation: TeamWrite) =>
      auth.withAccountSession(token, { lock: "share" }, ({ actor, vaultState }) =>
        Effect.gen(function* () {
          if (
            operation === "roster" &&
            decideRosterWrite(actor.role, { kind: "precheck", state: vaultState }).kind ===
              "installation"
          ) {
            yield* getTeam(teamId, "share");
          } else {
            yield* requireTeamAdmin(teamId, actor, "share");
          }
        }),
      ),
    persisted("authorizeTeamWrite"),
  );

  const listMyTeams = Effect.fn("wsConnect.teams.listMyTeams")(function* (token: Bearer) {
    return yield* auth.withAccountSession(token, { lock: "share" }, ({ actor }) =>
      db
        .select({ team: teams, role: members.role })
        .from(teams)
        .innerJoin(members, eq(teams.id, members.teamId))
        .where(and(isNull(teams.archivedAt), eq(members.userId, actor.userId)))
        .orderBy(asc(teams.name), asc(teams.id))
        .pipe(Effect.map((rows) => rows.map(({ team, role }) => ({ ...teamView(team), role })))),
    );
  }, persisted("listMyTeams"));

  const listAdminTeams = Effect.fn("wsConnect.teams.listAdminTeams")(function* (token: Bearer) {
    return yield* auth.withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        const rows = yield* db.select().from(teams).orderBy(asc(teams.name), asc(teams.id));
        return rows.map(teamView);
      }),
    );
  }, persisted("listAdminTeams"));

  const createTeam = Effect.fn("wsConnect.teams.createTeam")(function* (
    token: Bearer,
    input: WsConnectCreateTeamRequest,
  ) {
    return yield* auth.withAccountSession(
      token,
      { lock: "update", ...(input.initialAdminUserId && { subjectId: input.initialAdminUserId }) },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          const admin = input.initialAdminUserId === undefined ? actor : subject;
          if (admin?.state !== "active")
            return yield* new LocalAuthError({ code: "user_not_found" });
          if (!admin.enabled) return yield* new LocalAuthError({ code: "user_disabled" });
          const [team] = yield* db.insert(teams).values({ name: input.name }).returning();
          if (!team) return yield* Effect.die("PostgreSQL did not return the new WS Connect team");
          yield* db
            .insert(members)
            .values({ teamId: team.id, userId: admin.userId, role: "admin" });
          yield* appendAuditEvent(db, {
            actor,
            teamId: team.id,
            action: "team.create",
            targetType: "team",
            targetId: team.id,
            details: { before: null, after: { name: team.name, archivedAt: null } },
          });
          yield* appendAuditEvent(db, {
            actor,
            teamId: team.id,
            action: "membership.set",
            targetType: "membership",
            targetId: admin.userId,
            details: { before: null, after: { role: "admin" } },
          });
          return teamView(team);
        }),
    );
  }, persisted("createTeam"));

  const setArchived = Effect.fn("wsConnect.teams.setArchived")(function* (
    token: Bearer,
    teamId: string,
    archived: boolean,
  ) {
    return yield* auth.withAccountSession(token, { lock: "update" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        const team = yield* getTeam(teamId, "update");
        if ((team.archivedAt !== null) === archived) return teamView(team);
        if (!archived) yield* requireEligibleTeamAdmin(db, team.id);
        const revoked = archived ? yield* revokeTeamHostAccess(db, team) : {};
        const updated = yield* storeArchived(db, team.id, archived);
        if (!updated) return yield* Effect.die("PostgreSQL lost the locked WS Connect team");
        const result = teamView(updated);
        yield* appendAuditEvent(db, {
          actor,
          teamId: team.id,
          action: archived ? "team.archive" : "team.restore",
          targetType: "team",
          targetId: team.id,
          details: {
            before: { archivedAt: team.archivedAt?.toISOString() ?? null },
            after: { archivedAt: result.archivedAt },
            ...revoked,
          },
        });
        return result;
      }),
    );
  }, persisted("setArchived"));

  const rename = Effect.fn("wsConnect.teams.rename")(function* (
    token: Bearer,
    teamId: string,
    name: string,
  ) {
    return yield* auth.withAccountSession(token, { lock: "update" }, ({ actor }) =>
      Effect.gen(function* () {
        const team = yield* requireTeamAdmin(teamId, actor, "update");
        if (team.name === name) return teamView(team);
        yield* db.update(teams).set({ name }).where(eq(teams.id, teamId));
        yield* appendAuditEvent(db, {
          actor,
          teamId: team.id,
          action: "team.rename",
          targetType: "team",
          targetId: team.id,
          details: { before: { name: team.name }, after: { name } },
        });
        return teamView({ ...team, name });
      }),
    );
  }, persisted("renameTeam"));

  const listMembers = Effect.fn("wsConnect.teams.listMembers")(function* (
    token: Bearer,
    teamId: string,
  ) {
    return yield* auth.withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireTeamAdmin(teamId, actor, "share");
        const rows = yield* db
          .select({
            userId: users.userId,
            username: users.username,
            displayName: users.displayName,
            enabled: users.enabled,
            role: members.role,
          })
          .from(members)
          .innerJoin(users, eq(members.userId, users.userId))
          .where(and(eq(members.teamId, teamId), eq(users.state, "active")))
          .orderBy(asc(users.username));
        return rows.map((row) => ({
          ...LocalAuth.accountIdentityView(row),
          enabled: row.enabled,
          role: row.role,
        }));
      }),
    );
  }, persisted("listTeamMembers"));

  const listAccounts = Effect.fn("wsConnect.teams.listAccounts")(function* (
    token: Bearer,
    teamId: string,
  ) {
    return yield* auth.withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireTeamAdmin(teamId, actor, "share");
        const rows = yield* db
          .select({
            userId: users.userId,
            username: users.username,
            displayName: users.displayName,
            state: users.state,
            enabled: users.enabled,
          })
          .from(users)
          .where(inArray(users.state, ["active", "closed"]))
          .orderBy(asc(users.username), asc(users.userId));
        return rows.map((row): WsConnectTeamAccount => ({
          ...LocalAuth.accountIdentityView(row),
          status: row.state === "closed" ? "closed" : row.enabled ? "enabled" : "disabled",
        }));
      }),
    );
  }, persisted("listTeamAccounts"));

  const putMember = Effect.fn("wsConnect.teams.putMember")(function* (
    token: Bearer,
    teamId: string,
    userId: string,
    input: WsConnectPutTeamMemberRequest,
  ) {
    return yield* auth.withAccountSession(
      token,
      { lock: "update", subjectId: userId },
      ({ actor, subject, vaultState }) =>
        Effect.gen(function* () {
          if (input.recovery) {
            const decision = decideRosterWrite(actor.role, { kind: "recover", state: vaultState });
            if (decision.kind === "refuse")
              return yield* new LocalAuthError({ code: decision.code });
          }
          const team = input.recovery
            ? yield* getTeam(teamId, "update")
            : yield* requireTeamAdmin(teamId, actor, "update");
          if (subject?.state !== "active")
            return yield* new LocalAuthError({ code: "user_not_found" });
          const current = yield* membership(team.id, subject.userId);
          if (current && !input.recovery && input.addOnly) {
            return yield* new LocalAuthError({ code: "already_team_member" });
          }
          const addsOrPromotes = !current || (input.role === "admin" && current.role !== "admin");
          if (!subject.enabled && (addsOrPromotes || input.recovery)) {
            return yield* new LocalAuthError({ code: "user_disabled" });
          }
          if (current?.role === "admin" && subject.enabled && input.role === "member") {
            yield* requireEligibleTeamAdmin(db, team.id, subject.userId);
          }
          if (current?.role !== input.role) {
            yield* storeMemberRole(db, team.id, subject.userId, input.role);
            yield* appendAuditEvent(db, {
              actor,
              teamId: team.id,
              action: input.recovery ? "membership.recover" : "membership.set",
              targetType: "membership",
              targetId: subject.userId,
              details: {
                before: current ? { role: current.role } : null,
                after: { role: input.role },
              },
            });
          }
          return {
            ...LocalAuth.accountIdentityView(subject),
            enabled: subject.enabled,
            role: input.role,
          };
        }),
    );
  }, persisted("putTeamMember"));

  const removeMember = Effect.fn("wsConnect.teams.removeMember")(function* (
    token: Bearer,
    teamId: string,
    userId: string,
  ) {
    return yield* auth.withAccountSession(
      token,
      { lock: "update", subjectId: userId },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          const team = yield* requireTeamAdmin(teamId, actor, "update");
          if (!subject) return;
          const current = yield* membership(team.id, subject.userId);
          if (!current) return;
          if (current.role === "admin" && subject.enabled) {
            yield* requireEligibleTeamAdmin(db, team.id, subject.userId);
          }
          yield* db.delete(members).where(memberKey(team.id, subject.userId));
          const grantsRevoked = yield* disableMemberGrants(db, team.id, subject.userId);
          yield* appendAuditEvent(db, {
            actor,
            teamId: team.id,
            action: "membership.remove",
            targetType: "membership",
            targetId: subject.userId,
            details: {
              before: { role: current.role },
              after: null,
              grantsRevoked,
            },
          });
        }),
    );
  }, persisted("removeTeamMember"));

  return Teams.of({
    listMyTeams,
    listAdminTeams,
    createTeam,
    setArchived,
    authorizeAdminRead,
    authorizeWrite,
    rename,
    listMembers,
    listAccounts,
    putMember,
    removeMember,
  });
});

export const layer = Layer.effect(Teams, make);
