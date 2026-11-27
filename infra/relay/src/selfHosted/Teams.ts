import {
  type WsConnectAccount,
  type WsConnectCreateTeamRequest,
  type WsConnectMyTeam,
  type WsConnectPutTeamMemberRequest,
  type WsConnectTeam,
  type WsConnectTeamAccount,
  type WsConnectTeamMember,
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
import { appendAuditEvent } from "./AuditRecord.ts";
import * as LocalAuth from "./LocalAuth.ts";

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
      actor: TeamActor,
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
    if (!caller && actor.role !== "admin") {
      return yield* new LocalAuthError({ code: "team_not_found" });
    }
    if (caller?.role !== "admin") {
      return yield* new LocalAuthError({ code: "team_admin_required" });
    }
    return team;
  });

  const authorizeAdminRead = Effect.fn("wsConnect.teams.authorizeAdminRead")(
    (actor: TeamActor, teamId: string) => requireTeamAdmin(teamId, actor),
    Effect.asVoid,
    persisted("authorizeTeamAdminRead"),
  );

  const authorizeWrite = Effect.fn("wsConnect.teams.authorizeWrite")(
    function* (actor: TeamActor, teamId: string, operation: TeamWrite) {
      // Roster recovery uses installation authority and can run on archived teams.
      if (operation === "roster" && actor.role === "admin") {
        yield* getTeam(teamId, "share");
      } else {
        yield* requireTeamAdmin(teamId, actor, "share");
      }
    },
    db.$client.withTransaction,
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

  const revokeTeamHostAccess = Effect.fn("wsConnect.teams.revokeTeamHostAccess")(function* ({
    id,
    legacyDefault,
  }: TeamRow) {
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
        const revoked = archived ? yield* revokeTeamHostAccess(team) : {};
        const [updated] = yield* db
          .update(teams)
          .set({ archivedAt: archived ? sql`statement_timestamp()` : null })
          .where(eq(teams.id, teamId))
          .returning();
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
      ({ actor, subject }) =>
        Effect.gen(function* () {
          if (input.recovery) yield* requireInstallationAdmin(actor);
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
            yield* db
              .insert(members)
              .values({ teamId: team.id, userId: subject.userId, role: input.role })
              .onConflictDoUpdate({
                target: [members.teamId, members.userId],
                set: { role: input.role },
              });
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
          const [revoked] = yield* db.$client<{ readonly count: number }>`
            WITH revoked AS (
              UPDATE ws_team_host_grants SET enabled = false, version = version + 1
              WHERE team_id = ${team.id} AND account_id = ${subject.userId} AND enabled
              RETURNING 1
            )
            SELECT count(*)::integer AS count FROM revoked
          `;
          yield* db.delete(members).where(memberKey(team.id, subject.userId));
          yield* appendAuditEvent(db, {
            actor,
            teamId: team.id,
            action: "membership.remove",
            targetType: "membership",
            targetId: subject.userId,
            details: {
              before: { role: current.role },
              after: null,
              grantsRevoked: revoked?.count ?? 0,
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
