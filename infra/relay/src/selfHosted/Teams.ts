import {
  type WsConnectCreateTeamRequest,
  type WsConnectMyTeam,
  type WsConnectPutTeamMemberRequest,
  type WsConnectTeam,
  type WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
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
import {
  wsTeamHostEnrollmentTeams as links,
  wsTeamHostGrants as grants,
} from "../persistence/wsTeamHostSchema.ts";
import { requireEligibleTeamAdmin } from "./AdminGuard.ts";
import { type Failure, LocalAuthError, persisted } from "./AuthErrors.ts";
import { LocalAuth } from "./LocalAuth.ts";

type Bearer = Redacted.Redacted<string>;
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
    readonly rename: (
      token: Bearer,
      teamId: string,
      name: string,
    ) => Effect.Effect<WsConnectTeam, Failure>;
    readonly listMembers: (
      token: Bearer,
      teamId: string,
    ) => Effect.Effect<ReadonlyArray<WsConnectTeamMember>, Failure>;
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
  const auth = yield* LocalAuth;

  const lockTeam = Effect.fn("wsConnect.teams.lockTeam")(function* (
    teamId: string,
    lock: "share" | "update",
  ) {
    const [team] = yield* db.select().from(teams).where(eq(teams.id, teamId)).for(lock);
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
    userId: string,
    lock: "share" | "update",
  ) {
    const team = yield* lockTeam(teamId, lock);
    if (team.archivedAt) return yield* new LocalAuthError({ code: "team_not_found" });
    if ((yield* membership(teamId, userId))?.role !== "admin") {
      return yield* new LocalAuthError({ code: "team_admin_required" });
    }
    return team;
  });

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
        if (actor.role !== "admin") return yield* new LocalAuthError({ code: "admin_required" });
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
          if (actor.role !== "admin") return yield* new LocalAuthError({ code: "admin_required" });
          const admin = input.initialAdminUserId === undefined ? actor : subject;
          if (!admin) return yield* new LocalAuthError({ code: "user_not_found" });
          if (!admin.enabled) return yield* new LocalAuthError({ code: "user_disabled" });
          const [team] = yield* db.insert(teams).values({ name: input.name }).returning();
          if (!team) return yield* Effect.die("PostgreSQL did not return the new WS Connect team");
          yield* db
            .insert(members)
            .values({ teamId: team.id, userId: admin.userId, role: "admin" });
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
        if (actor.role !== "admin") return yield* new LocalAuthError({ code: "admin_required" });
        const team = yield* lockTeam(teamId, "update");
        if ((team.archivedAt !== null) === archived) return teamView(team);
        if (archived) {
          yield* db.delete(grants).where(eq(grants.teamId, teamId));
          yield* db.delete(links).where(eq(links.teamId, teamId));
        } else {
          yield* requireEligibleTeamAdmin(db, teamId);
        }
        const [updated] = yield* db
          .update(teams)
          .set({ archivedAt: archived ? sql`statement_timestamp()` : null })
          .where(eq(teams.id, teamId))
          .returning();
        if (!updated) return yield* Effect.die("PostgreSQL lost the locked WS Connect team");
        return teamView(updated);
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
        const team = yield* requireTeamAdmin(teamId, actor.userId, "update");
        if (team.name === name) return teamView(team);
        yield* db.update(teams).set({ name }).where(eq(teams.id, teamId));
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
        yield* requireTeamAdmin(teamId, actor.userId, "share");
        return yield* db
          .select({
            userId: users.userId,
            username: users.username,
            enabled: users.enabled,
            role: members.role,
          })
          .from(members)
          .innerJoin(users, eq(members.userId, users.userId))
          .where(eq(members.teamId, teamId))
          .orderBy(asc(users.username));
      }),
    );
  }, persisted("listTeamMembers"));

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
          if (input.recovery) {
            if (actor.role !== "admin")
              return yield* new LocalAuthError({ code: "admin_required" });
            yield* lockTeam(teamId, "update");
          } else {
            yield* requireTeamAdmin(teamId, actor.userId, "update");
          }
          if (!subject) return yield* new LocalAuthError({ code: "user_not_found" });
          if (input.recovery && !subject.enabled)
            return yield* new LocalAuthError({ code: "user_disabled" });
          const current = yield* membership(teamId, subject.userId);
          if (current?.role === "admin" && subject.enabled && input.role === "member") {
            yield* requireEligibleTeamAdmin(db, teamId, subject.userId);
          }
          if (current?.role !== input.role) {
            yield* db
              .insert(members)
              .values({ teamId, userId: subject.userId, role: input.role })
              .onConflictDoUpdate({
                target: [members.teamId, members.userId],
                set: { role: input.role },
              });
          }
          return {
            userId: subject.userId,
            username: subject.username,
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
          yield* requireTeamAdmin(teamId, actor.userId, "update");
          if (!subject) return;
          const current = yield* membership(teamId, subject.userId);
          if (!current) return;
          if (current.role === "admin" && subject.enabled) {
            yield* requireEligibleTeamAdmin(db, teamId, subject.userId);
          }
          yield* db
            .update(grants)
            .set({ enabled: false, version: sql`${grants.version} + 1` })
            .where(
              and(
                eq(grants.teamId, teamId),
                eq(grants.accountId, subject.userId),
                eq(grants.enabled, true),
              ),
            );
          yield* db.delete(members).where(memberKey(teamId, subject.userId));
        }),
    );
  }, persisted("removeTeamMember"));

  return Teams.of({
    listMyTeams,
    listAdminTeams,
    createTeam,
    setArchived,
    rename,
    listMembers,
    putMember,
    removeMember,
  });
});

export const layer = Layer.effect(Teams, make);
