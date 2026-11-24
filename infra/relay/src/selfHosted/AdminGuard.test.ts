import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";

const password = Redacted.make("fixture member passphrase");
const installationAdmin = { username: "fixture-admin", password };
const otherAccount = { username: "fixture-other", password };
const realPostgres = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;

const withServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Database.migrate.pipe(
    Effect.andThen(effect),
    Effect.provide(
      Teams.layer.pipe(
        Layer.provideMerge(LocalAuth.layer),
        Layer.provideMerge(realPostgres ? layerNativeTeamDatabase : layerTestDatabase),
      ),
    ),
  );

const fixture = Effect.gen(function* () {
  const auth = yield* LocalAuth.LocalAuth;
  const teams = yield* Teams.Teams;
  yield* auth.bootstrapAdmin(installationAdmin);
  const first = yield* auth.login(installationAdmin);
  const second = yield* activateTestUser(auth, first.accessToken, otherAccount);
  return { auth, teams, first, second };
});

describe("WS Connect administrator guard", () => {
  it.live("protects each active team when an account loses access", () =>
    withServices(
      Effect.gen(function* () {
        const { auth, teams, first, second } = yield* fixture;
        const target = second.account.userId;
        const team = yield* teams.createTeam(first.accessToken, {
          name: "Protected team",
          initialAdminUserId: target,
        });
        const disable = auth.setUserStatus(first.accessToken, target, false);
        for (const change of [
          teams.removeMember(second.accessToken, team.id, target),
          teams.putMember(second.accessToken, team.id, target, { role: "member" }),
          disable,
          auth.closeUser(first.accessToken, target),
        ]) {
          expect(yield* Effect.result(change.pipe(Effect.asVoid))).toMatchObject({
            failure: { code: "last_team_admin" },
          });
        }
        const another = yield* teams.createTeam(first.accessToken, {
          name: "Another protected team",
          initialAdminUserId: target,
        });
        yield* teams.setArchived(first.accessToken, team.id, true);
        expect(yield* Effect.result(disable)).toMatchObject({
          failure: { code: "last_team_admin" },
        });
        yield* teams.setArchived(first.accessToken, another.id, true);
        yield* disable;
        expect(yield* Effect.result(auth.session(second.accessToken))).toMatchObject({
          failure: { code: "invalid_session" },
        });
        expect(
          yield* Effect.result(teams.setArchived(first.accessToken, team.id, false)),
        ).toMatchObject({ failure: { code: "last_team_admin" } });
        yield* teams.putMember(first.accessToken, team.id, first.account.userId, {
          role: "admin",
          recovery: true,
        });
        expect((yield* teams.setArchived(first.accessToken, team.id, false)).archivedAt).toBeNull();
      }),
    ),
  );

  it.live("allows explicit installation promotion and recovers only the named administrator", () =>
    withServices(
      Effect.gen(function* () {
        const { auth, first, second } = yield* fixture;
        const firstId = first.account.userId;
        const secondId = second.account.userId;
        expect(
          yield* Effect.result(auth.setUserRole(second.accessToken, secondId, "admin")),
        ).toMatchObject({ failure: { code: "admin_required" } });
        const resetRequest = { purpose: "reset", userId: secondId } as const;
        const { code } = yield* auth.issueInvitation(first.accessToken, resetRequest);
        const { ticket } = yield* auth.redeemInvitation(code);
        expect(yield* auth.setUserRole(first.accessToken, secondId, "admin")).toMatchObject({
          userId: secondId,
          role: "admin",
        });
        expect(yield* Effect.result(auth.authorizeActivation(ticket))).toMatchObject({
          failure: { code: "invalid_activation_ticket" },
        });
        expect(
          yield* Effect.result(auth.issueInvitation(first.accessToken, resetRequest)),
        ).toMatchObject({
          failure: { code: "admin_account_required" },
        });
        expect(
          yield* Effect.result(auth.bootstrapAdmin({ username: "fixture-extra", password })),
        ).toMatchObject({ failure: { code: "bootstrap_already_completed" } });
        expect((yield* auth.session(second.accessToken)).account.role).toBe("admin");

        const newPassword = Redacted.make("fixture replacement passphrase");
        yield* auth.resetAdminPassword({
          username: second.account.username,
          password: newPassword,
        });
        expect(yield* Effect.result(auth.session(second.accessToken))).toMatchObject({
          failure: { code: "invalid_session" },
        });
        expect((yield* auth.session(first.accessToken)).account.userId).toBe(firstId);
        const afterRecovery = yield* auth.login({ ...otherAccount, password: newPassword });
        expect(afterRecovery.account.userId).toBe(secondId);
        yield* auth.setUserStatus(first.accessToken, secondId, false);
        expect(
          yield* Effect.result(auth.setUserStatus(first.accessToken, firstId, false)),
        ).toMatchObject({ failure: { code: "last_installation_admin" } });
        expect(
          yield* Effect.result(auth.setUserRole(first.accessToken, firstId, "member")),
        ).toMatchObject({ failure: { code: "last_installation_admin" } });
        expect(yield* Effect.result(auth.closeUser(first.accessToken, firstId))).toMatchObject({
          failure: { code: "last_installation_admin" },
        });
      }),
    ),
  );

  it.live("rejects new authority for disabled accounts while allowing demotion and removal", () =>
    withServices(
      Effect.gen(function* () {
        const { auth, teams, first, second } = yield* fixture;
        const { $client: sql } = yield* RelayDb.RelayDb;
        const token = first.accessToken;
        const team = yield* teams.createTeam(token, { name: "Managed roster" });
        const { invitation } = yield* auth.issueInvitation(token, {
          purpose: "activate",
          username: "pending-roster-entry",
        });
        for (const attempt of [
          teams
            .createTeam(token, {
              name: "Pending administrator",
              initialAdminUserId: invitation.userId,
            })
            .pipe(Effect.asVoid),
          teams
            .putMember(token, team.id, invitation.userId, { role: "member" })
            .pipe(Effect.asVoid),
          teams
            .putMember(token, team.id, invitation.userId, { role: "admin", recovery: true })
            .pipe(Effect.asVoid),
        ]) {
          expect(yield* Effect.result(attempt)).toMatchObject({
            failure: { code: "user_not_found" },
          });
        }
        const { account: outsider } = yield* activateTestUser(auth, token, {
          username: "disabled-outsider",
          password,
        });
        const memberId = second.account.userId;
        yield* teams.putMember(token, team.id, memberId, { role: "admin" });
        yield* auth.setUserStatus(token, memberId, false);
        yield* auth.setUserStatus(token, outsider.userId, false);

        expect(yield* teams.putMember(token, team.id, memberId, { role: "member" })).toMatchObject({
          enabled: false,
          role: "member",
        });
        const members = yield* teams.listMembers(token, team.id);
        const attempts = [
          teams.putMember(token, team.id, outsider.userId, { role: "member" }),
          teams.putMember(token, team.id, memberId, { role: "admin" }),
          teams.putMember(token, team.id, memberId, { role: "admin", recovery: true }),
        ];
        for (const attempt of attempts) {
          expect.soft(yield* Effect.result(attempt)).toMatchObject({
            failure: { code: "user_disabled" },
          });
        }
        expect.soft(yield* teams.listMembers(token, team.id)).toEqual(members);

        const auditCount = sql`SELECT count(*)::int AS count FROM ws_connect_audit_events`;
        const beforeListing = yield* auditCount;
        const accounts = yield* teams.listAccounts(token, team.id);
        expect(yield* auditCount).toEqual(beforeListing);
        yield* teams.removeMember(token, team.id, memberId);
        expect((yield* teams.listMembers(token, team.id)).map(({ userId }) => userId)).toEqual([
          first.account.userId,
        ]);
        expect(yield* teams.listAccounts(token, team.id)).toEqual(accounts);
      }),
    ),
  );

  it.live(
    "commits scoped audit records with administrative writes and rolls back on audit failure",
    () =>
      withServices(
        Effect.gen(function* () {
          const { auth, teams, first, second } = yield* fixture;
          const { $client: sql } = yield* RelayDb.RelayDb;
          const team = yield* teams.createTeam(first.accessToken, { name: "Before rename" });
          yield* teams.rename(first.accessToken, team.id, "After rename");
          yield* teams.putMember(first.accessToken, team.id, second.account.userId, {
            role: "admin",
            recovery: true,
          });
          yield* auth.setUserRole(first.accessToken, second.account.userId, "admin");
          yield* auth.resetAdminPassword(otherAccount);
          expect(
            yield* sql`
            SELECT actor_id, actor_name, team_id, target_type, target_id, details
            FROM ws_connect_audit_events WHERE action = 'team.rename' AND team_id = ${team.id}
          `,
          ).toEqual([
            {
              actor_id: first.account.userId,
              actor_name: first.account.username,
              team_id: team.id,
              target_type: "team",
              target_id: team.id,
              details: { before: { name: "Before rename" }, after: { name: "After rename" } },
            },
          ]);
          expect(
            yield* sql`
            SELECT actor_id, target_id, details FROM ws_connect_audit_events
            WHERE action = 'membership.recover' AND team_id = ${team.id}
          `,
          ).toEqual([
            {
              actor_id: first.account.userId,
              target_id: second.account.userId,
              details: { before: null, after: { role: "admin" } },
            },
          ]);
          expect(
            yield* sql`
            SELECT actor_id, actor_name, team_id, target_id, details
            FROM ws_connect_audit_events WHERE action = 'account.recover'
          `,
          ).toEqual([
            {
              actor_id: null,
              actor_name: "local operator",
              team_id: null,
              target_id: second.account.userId,
              details: { sessionsRevoked: 1 },
            },
          ]);

          yield* sql`
          ALTER TABLE ws_connect_audit_events ADD CHECK (details -> 'after' ->> 'name' <> 'Blocked rename')
        `;
          expect(
            yield* Effect.result(teams.rename(first.accessToken, team.id, "Blocked rename")),
          ).toMatchObject({ failure: { _tag: "LocalAuthSystemError" } });
          expect(yield* teams.listMyTeams(first.accessToken)).toContainEqual({
            ...team,
            name: "After rename",
            role: "admin",
          });
        }),
      ),
  );

  it.live(
    "preserves host links and Library data on archive and removes all grants atomically at closure",
    () =>
      withServices(
        Effect.gen(function* () {
          const { auth, teams, first, second } = yield* fixture;
          const { $client: sql } = yield* RelayDb.RelayDb;
          const [legacy] = yield* teams.listMyTeams(first.accessToken);
          if (!legacy?.legacyDefault) return yield* Effect.die("Expected the original team");
          const extra = yield* teams.createTeam(first.accessToken, { name: "Extra team" });
          const member = second.account.userId;
          yield* teams.putMember(first.accessToken, extra.id, member, { role: "member" });
          const enrollment = "fixture-enrollment";
          const namespace = `ws-connect:team:${legacy.id}`;
          yield* sql`
          INSERT INTO ws_team_host_enrollments (
            enrollment_id, environment_id, anchor_team_id, revision, current, status,
            initiating_account_id, challenge_id, challenge_issued_at, challenge_expires_at,
            relay_issuer, relay_key_thumbprint
          )
          VALUES (
            ${enrollment}, 'fixture-environment', ${legacy.id}, 1, true, 'pending',
            ${first.account.userId}, 'fixture-challenge', 1, 2, 'https://relay.example.test', 'fixture-key'
          )
        `;
          yield* sql`
          INSERT INTO ws_team_host_enrollment_teams (enrollment_id, team_id, approval_id)
          VALUES (${enrollment}, ${legacy.id}, NULL), (${enrollment}, ${extra.id}, 'other-approval')
        `;
          yield* sql`
          INSERT INTO ws_team_host_grants (enrollment_id, team_id, account_id, grant_id, version, enabled, profile)
          VALUES
            (${enrollment}, ${legacy.id}, ${member}, 'legacy-grant', 3, true, 'viewer'),
            (${enrollment}, ${extra.id}, ${member}, 'other-grant', 5, true, 'viewer')
        `;
          yield* sql`
          INSERT INTO relay_registry_accounts (user_id, revision_clock) VALUES (${namespace}, 17)
        `;
          const grantRows = sql`
          SELECT grant_id, enabled, version FROM ws_team_host_grants
          WHERE enrollment_id = ${enrollment} ORDER BY grant_id
        `;
          const linkRows = sql`
            SELECT team_id, approval_id FROM ws_team_host_enrollment_teams
            WHERE enrollment_id = ${enrollment} ORDER BY approval_id NULLS FIRST
          `;
          const originalLinks = [
            { team_id: legacy.id, approval_id: null },
            { team_id: extra.id, approval_id: "other-approval" },
          ];
          yield* teams.removeMember(first.accessToken, legacy.id, member);
          yield* teams.putMember(first.accessToken, legacy.id, member, { role: "member" });
          const otherGrant = { grant_id: "other-grant", enabled: true, version: 5 };
          expect(yield* grantRows).toEqual([
            { grant_id: "legacy-grant", enabled: false, version: 4 },
            otherGrant,
          ]);

          yield* teams.setArchived(first.accessToken, legacy.id, true);
          expect((yield* teams.listMyTeams(second.accessToken)).map(({ id }) => id)).toEqual([
            extra.id,
          ]);
          expect(yield* linkRows).toEqual(originalLinks);
          yield* teams.setArchived(first.accessToken, legacy.id, false);
          expect(yield* grantRows).toEqual([otherGrant]);
          expect(yield* linkRows).toEqual(originalLinks);
          expect(
            yield* sql`SELECT anchor_team_id FROM ws_team_host_enrollments WHERE enrollment_id = ${enrollment}`,
          ).toEqual([{ anchor_team_id: legacy.id }]);
          expect(
            yield* sql`SELECT revision_clock FROM relay_registry_accounts WHERE user_id = ${namespace}`,
          ).toEqual([{ revision_clock: 17 }]);

          const ownerNamespace = `ws-connect:private:${member}`;
          yield* sql`
            INSERT INTO relay_registry_accounts (user_id, revision_clock) VALUES (${ownerNamespace}, 19)
          `;
          yield* sql`
            INSERT INTO ws_team_host_grants (enrollment_id, team_id, account_id, grant_id, version, enabled, profile)
            VALUES
              (${enrollment}, ${legacy.id}, ${member}, 'disabled-grant', 4, false, 'viewer'),
              (${enrollment}, ${legacy.id}, ${first.account.userId}, 'kept-grant', 1, true, 'viewer')
          `;
          const { code } = yield* auth.issueInvitation(first.accessToken, {
            purpose: "reset",
            userId: member,
          });
          const { ticket } = yield* auth.redeemInvitation(code);
          const close = auth.closeUser(first.accessToken, member);
          yield* sql`ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_fixture_closure CHECK (action <> 'account.close')`;
          expect(yield* Effect.result(close)).toMatchObject({
            failure: { _tag: "LocalAuthSystemError" },
          });
          expect((yield* auth.session(second.accessToken)).account.userId).toBe(member);
          expect(yield* grantRows).toHaveLength(3);
          yield* auth.authorizeActivation(ticket);
          expect(yield* teams.listMyTeams(second.accessToken)).toHaveLength(2);
          yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_fixture_closure`;

          expect(yield* close).toMatchObject({ userId: member, libraryDisposition: "kept" });
          expect(
            yield* sql`
            SELECT state, enabled, password_hash IS NULL AS password_cleared, library_disposition
            FROM ws_connect_users WHERE user_id = ${member}
          `,
          ).toEqual([
            {
              state: "closed",
              enabled: false,
              password_cleared: true,
              library_disposition: "kept",
            },
          ]);
          expect(yield* Effect.result(auth.session(second.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          expect(yield* Effect.result(auth.authorizeActivation(ticket))).toMatchObject({
            failure: { code: "invalid_activation_ticket" },
          });
          expect(
            yield* sql`SELECT 1 FROM ws_connect_invitations WHERE user_id = ${member}`,
          ).toEqual([]);
          expect(
            yield* sql`SELECT 1 FROM ws_connect_team_members WHERE user_id = ${member}`,
          ).toEqual([]);
          expect(yield* grantRows).toEqual([{ grant_id: "kept-grant", enabled: true, version: 1 }]);
          expect(yield* linkRows).toEqual(originalLinks);
          expect(
            yield* sql`SELECT revision_clock FROM relay_registry_accounts WHERE user_id = ${ownerNamespace}`,
          ).toEqual([{ revision_clock: 19 }]);
          expect(
            yield* sql`SELECT details FROM ws_connect_audit_events WHERE action = 'account.close' AND target_id = ${member}`,
          ).toEqual([
            {
              details: {
                before: {
                  accountState: "active",
                  enabled: true,
                  username: second.account.username,
                },
                after: {
                  accountState: "closed",
                  enabled: false,
                  username: second.account.username,
                  libraryDisposition: "kept",
                },
                sessionsRevoked: 1,
                invitationsRevoked: 1,
                membershipsRemoved: 2,
                grantsRevoked: 2,
              },
            },
          ]);

          yield* sql`
            INSERT INTO ws_team_host_link_challenges (
              enrollment_id, team_id, team_name, initiating_account_id,
              challenge_id, approval_id, issued_at, expires_at, profile
            ) VALUES (
              ${enrollment}, ${extra.id}, ${extra.name}, ${first.account.userId},
              'fixture-link-challenge', 'fixture-link-approval', 1, 2, 'viewer'
            )
          `;
          yield* teams.setArchived(first.accessToken, extra.id, true);
          yield* teams.setArchived(first.accessToken, extra.id, false);
          expect(yield* linkRows).toEqual([originalLinks[0]]);
          expect(
            yield* sql`SELECT 1 FROM ws_team_host_link_challenges WHERE team_id = ${extra.id}`,
          ).toEqual([]);
          expect(yield* grantRows).toEqual([{ grant_id: "kept-grant", enabled: true, version: 1 }]);
          expect(
            yield* sql`SELECT details FROM ws_connect_audit_events WHERE action = 'team.archive' AND team_id = ${extra.id}`,
          ).toEqual([
            {
              details: {
                before: { archivedAt: null },
                after: { archivedAt: expect.any(String) },
                grantsRevoked: 0,
                linksRevoked: 1,
                challengesRevoked: 1,
              },
            },
          ]);
        }),
      ),
  );

  if (realPostgres) {
    it.live.each(["installation demotion", "team demotion", "team removal"] as const)(
      "keeps one administrator after concurrent %s on separate PostgreSQL connections",
      (operation) =>
        withServices(
          Effect.gen(function* () {
            const { auth, teams, first, second } = yield* fixture;
            const { $client: sql } = yield* RelayDb.RelayDb;
            const users = [first, second];
            const team = yield* teams.createTeam(first.accessToken, { name: "Race team" });
            yield* teams.putMember(first.accessToken, team.id, second.account.userId, {
              role: "admin",
            });
            yield* auth.setUserRole(first.accessToken, second.account.userId, "admin");

            const ready = yield* Queue.unbounded<number>();
            const start = yield* Deferred.make<void>();
            const decided = yield* Deferred.make<number>();
            const commit = yield* Deferred.make<void>();
            const contenders = yield* Effect.forEach(users, ({ accessToken, account }) => {
              const change =
                operation === "installation demotion"
                  ? auth.setUserRole(accessToken, account.userId, "member").pipe(Effect.asVoid)
                  : operation === "team demotion"
                    ? teams
                        .putMember(accessToken, team.id, account.userId, { role: "member" })
                        .pipe(Effect.asVoid)
                    : teams.removeMember(accessToken, team.id, account.userId);
              return sql
                .withTransaction(
                  Effect.gen(function* () {
                    const [connection] = yield* sql<{
                      pid: number;
                    }>`SELECT pg_backend_pid() AS pid`;
                    if (!connection) return yield* Effect.die("Expected a PostgreSQL backend ID");
                    yield* Queue.offer(ready, connection.pid);
                    yield* Deferred.await(start);
                    const result = yield* Effect.result(change);
                    yield* Deferred.succeed(decided, connection.pid);
                    if (Result.isSuccess(result)) yield* Deferred.await(commit);
                    return result;
                  }),
                )
                .pipe(Effect.forkScoped);
            });
            const firstPid = yield* Queue.take(ready);
            const secondPid = yield* Queue.take(ready);
            expect(firstPid).not.toBe(secondPid);
            yield* Deferred.succeed(start, undefined);
            const locks = yield* Effect.gen(function* () {
              const pid = yield* Deferred.await(decided);
              return yield* sql`
                SELECT mode FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND granted
              `;
            }).pipe(Effect.ensuring(Deferred.succeed(commit, undefined)));
            const results = yield* Effect.forEach(contenders, Fiber.join, {
              concurrency: "unbounded",
            });
            expect(locks).toEqual([{ mode: "ExclusiveLock" }]);
            expect(results.filter(Result.isSuccess)).toHaveLength(1);
            expect(results.filter(Result.isFailure)).toMatchObject([
              {
                failure: {
                  code:
                    operation === "installation demotion"
                      ? "last_installation_admin"
                      : "last_team_admin",
                },
              },
            ]);
            const eligible =
              operation === "installation demotion"
                ? yield* sql`SELECT user_id FROM ws_connect_users WHERE role = 'admin' AND enabled`
                : yield* sql`
                SELECT users.user_id FROM ws_connect_users users
                JOIN ws_connect_team_members members ON members.user_id = users.user_id
                WHERE members.team_id = ${team.id} AND members.role = 'admin' AND users.enabled
              `;
            expect(eligible).toHaveLength(1);
          }),
        ),
    );
  }
});
