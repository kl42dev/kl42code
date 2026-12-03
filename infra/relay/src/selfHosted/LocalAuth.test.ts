import { describe, expect, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Statement from "effect/sql/Statement";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as VaultAuthority from "./VaultAuthority.ts";
import * as VaultRecovery from "./VaultRecovery.ts";
import { adminPasswordRecoveryMessage } from "./adminPasswordRecoveryMessage.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";
import { generateVaultKey, sealVaultCanary } from "./vaultCrypto.ts";
import * as VaultState from "./VaultState.ts";

const initial = Redacted.make("test initial passphrase");
const replacement = Redacted.make("test replacement passphrase");
const reset = Redacted.make("test reset passphrase");
const admin = { username: "test-admin", password: initial };
const member = { username: "test-member", password: initial };
const realPostgres = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;

const withDatabase = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Database.migrate.pipe(
    Effect.andThen(test),
    Effect.provide(realPostgres ? layerNativeTeamDatabase : layerTestDatabase),
  );

const makeAuth = Effect.service(LocalAuth.LocalAuth).pipe(Effect.provide(LocalAuth.layer));

const withStatements = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const statements: Array<string> = [];
    const result = yield* operation.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          statements.push(statement.compile()[0]);
          return statement;
        }),
      ),
    );
    return { result, statements };
  });

const modeStates = {
  ordinary: { lifecycle: "ready", authorityMode: "disabled" },
  unprovisioned: { lifecycle: "unprovisioned", authorityMode: "disabled" },
  enabled: { lifecycle: "ready", authorityMode: "exception" },
  recovery: { lifecycle: "recovery", authorityMode: "disabled" },
} as const;

describe("remote invitation policy", () => {
  it.each([
    ["issue", "invitation_not_applicable"],
    ["redeem", "invalid_invitation"],
    ["ticket_precheck", "invalid_activation_ticket"],
    ["completion_precheck", "invalid_activation_ticket"],
    ["completion_commit", "invalid_activation_ticket"],
  ] as const)("uses the existing refusal at %s", (stage, refusal) => {
    for (const state of [modeStates.enabled, modeStates.recovery]) {
      expect(VaultAuthority.decideRemoteInvitation(state, "reset", stage)).toBe(refusal);
    }
    for (const state of [modeStates.ordinary, modeStates.unprovisioned]) {
      expect(VaultAuthority.decideRemoteInvitation(state, "reset", stage)).toBe("allow");
    }
    expect(VaultAuthority.decideRemoteInvitation(modeStates.enabled, "activate", stage)).toBe(
      "allow",
    );
    expect(VaultAuthority.decideRemoteInvitation(modeStates.recovery, "activate", stage)).toBe(
      refusal,
    );
  });
});

describe("remote Team roster policy", () => {
  it.each([
    ["ordinary", "precheck", "admin", "installation"],
    ["unprovisioned", "precheck", "admin", "installation"],
    ["ordinary", "precheck", "member", "require_team_admin"],
    ["enabled", "precheck", "admin", "require_team_admin"],
    ["enabled", "precheck", "member", "require_team_admin"],
    ["recovery", "precheck", "admin", "require_team_admin"],
    ["ordinary", "recover", "admin", "installation"],
    ["ordinary", "recover", "member", "admin_required"],
    ["enabled", "recover", "admin", "team_admin_required"],
    ["enabled", "recover", "member", "admin_required"],
    ["recovery", "recover", "admin", "team_admin_required"],
  ] as const)("%s %s by %s", (state, kind, role, expected) => {
    const decision = VaultAuthority.decideRosterWrite(role, { kind, state: modeStates[state] });
    expect(decision.kind === "refuse" ? decision.code : decision.kind).toBe(expected);
  });

  it.each([
    ["admin", "admin", "allow"],
    ["member", "admin", "allow"],
    ["admin", "member", "team_admin_required"],
    ["member", "member", "team_admin_required"],
    ["admin", undefined, "team_admin_required"],
    ["member", undefined, "team_not_found"],
  ] as const)("matches ordinary Team-admin scope for %s / %s", (role, teamRole, expected) => {
    const decision = VaultAuthority.decideRosterWrite(role, { kind: "team_role", role: teamRole });
    expect(decision.kind === "refuse" ? decision.code : decision.kind).toBe(expected);
  });
});

describe("LocalAuth", () => {
  it.effect("refuses even valid remote reset credentials while retaining ordinary activation", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const { $client } = yield* RelayDb.RelayDb;
        yield* VaultState.withLockedState("update", () =>
          VaultState.activateFirstKey(
            sealVaultCanary("00000000-0000-4000-8000-000000000022", generateVaultKey()),
          ),
        );
        yield* auth.bootstrapAdmin(admin);
        const { accessToken } = yield* auth.login(admin);
        const first = yield* activateTestUser(auth, accessToken, member);
        const second = yield* activateTestUser(auth, accessToken, {
          ...member,
          username: "other-member",
        });
        const issue = (userId: string) =>
          auth.issueInvitation(accessToken, { purpose: "reset", userId });
        const dormant = yield* withStatements(issue(first.account.userId));
        const redeemed = yield* withStatements(auth.redeemInvitation(dormant.result.code));
        const checked = yield* withStatements(auth.authorizeActivation(redeemed.result.ticket));
        const resetGrant = yield* withStatements(
          auth.completeActivation(redeemed.result.ticket, reset),
        );
        expect(
          [dormant, redeemed, checked, resetGrant].map(({ statements }) => statements.length),
        ).toEqual([7, 5, 1, 9]);
        for (const stage of [redeemed, checked, resetGrant]) {
          expect.soft(stage.statements[0]).toMatch(/ws_vault_state.*for share/isu);
        }
        expect(yield* auth.session(resetGrant.result.accessToken)).toMatchObject({
          account: { userId: first.account.userId },
        });
        const { ticket } = yield* auth.redeemInvitation((yield* issue(first.account.userId)).code);
        const { code } = yield* issue(second.account.userId);
        const pending = yield* auth.issueInvitation(accessToken, {
          purpose: "activate",
          username: "pending-after-cut",
        });

        yield* $client`UPDATE ws_vault_state SET authority_mode = 'exception'`;
        for (const [operation, refusal, statements] of [
          [auth.authorizeActivation(ticket), "invalid_activation_ticket", 1],
          [
            auth.completeActivation(ticket, replacement).pipe(Effect.asVoid),
            "invalid_activation_ticket",
            1,
          ],
          [auth.redeemInvitation(code).pipe(Effect.asVoid), "invalid_invitation", 1],
          [issue(second.account.userId).pipe(Effect.asVoid), "invitation_not_applicable", 4],
        ] as const) {
          const observed = yield* withStatements(Effect.result(operation));
          expect.soft(observed.result).toMatchObject({ failure: { code: refusal } });
          expect.soft(observed.statements).toHaveLength(statements);
        }
        yield* auth.session(resetGrant.result.accessToken);
        expect(yield* $client`SELECT purpose FROM ws_connect_invitations ORDER BY purpose`).toEqual(
          [{ purpose: "activate" }, { purpose: "reset" }, { purpose: "reset" }],
        );

        const activation = yield* auth.redeemInvitation(pending.code);
        yield* auth.authorizeActivation(activation.ticket);
        const activated = yield* auth.completeActivation(activation.ticket, replacement);
        expect(yield* auth.session(activated.accessToken)).toMatchObject({
          account: { username: "pending-after-cut" },
        });
        expect(
          yield* $client`SELECT 1 FROM ws_vault_accounts WHERE user_id = ${activated.account.userId}`,
        ).toEqual([]);
      }),
    ),
  );

  if (realPostgres) {
    it.live(
      "holds the state share through the session write and rechecks a pending login after the fence",
      () =>
        withDatabase(
          Effect.gen(function* () {
            const auth = yield* makeAuth;
            const { $client: db } = yield* RelayDb.RelayDb;
            const { userId } = yield* auth.bootstrapAdmin(admin);
            const inserting = yield* Deferred.make<void>();
            const insert = yield* Deferred.make<void>();
            const firstLogin = yield* auth.login(admin).pipe(
              Effect.provideService(Statement.CurrentTransformer, (statement) =>
                statement.compile()[0].startsWith('insert into "ws_connect_sessions"')
                  ? Deferred.succeed(inserting, undefined).pipe(
                      Effect.andThen(Deferred.await(insert)),
                      Effect.as(statement),
                    )
                  : Effect.succeed(statement),
              ),
              Effect.forkScoped,
            );
            yield* Effect.raceFirst(
              Deferred.await(inserting),
              Fiber.join(firstLogin).pipe(
                Effect.andThen(Effect.die("Login did not reach the session insert.")),
              ),
            );
            yield* Effect.gen(function* () {
              expect(
                yield* Effect.result(db`SELECT 1 FROM ws_vault_state FOR UPDATE NOWAIT`),
              ).toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
              expect(
                yield* Effect.result(
                  db`SELECT 1 FROM ws_connect_users WHERE user_id = ${userId} FOR UPDATE NOWAIT`,
                ),
              ).toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
            }).pipe(Effect.ensuring(Deferred.succeed(insert, undefined)));
            const previous = yield* Fiber.join(firstLogin);

            const passwordChecked = yield* Deferred.make<number>();
            const checkLockedUser = yield* Deferred.make<void>();
            const contender = yield* db
              .withTransaction(
                Effect.gen(function* () {
                  const [backend] = yield* db<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
                  if (!backend) return yield* Effect.die("Expected a PostgreSQL backend ID.");
                  return yield* auth.login(admin).pipe(
                    Effect.provideService(Statement.CurrentTransformer, (statement) =>
                      statement.compile()[0].toLowerCase().includes("for update")
                        ? Deferred.succeed(passwordChecked, backend.pid).pipe(
                            Effect.andThen(Deferred.await(checkLockedUser)),
                            Effect.as(statement),
                          )
                        : Effect.succeed(statement),
                    ),
                    Effect.result,
                  );
                }),
              )
              .pipe(Effect.forkScoped);
            const authenticatingPid = yield* Effect.raceFirst(
              Deferred.await(passwordChecked),
              Fiber.join(contender).pipe(
                Effect.andThen(Effect.die("Login did not reach its fresh account check.")),
              ),
            );
            yield* db
              .withTransaction(
                Effect.gen(function* () {
                  const [backend] = yield* db<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
                  expect(backend?.pid).not.toBe(authenticatingPid);
                  yield* VaultRecovery.fenceRestoredAuthority();
                }),
              )
              .pipe(Effect.ensuring(Deferred.succeed(checkLockedUser, undefined)));
            expect(yield* Fiber.join(contender)).toMatchObject({
              failure: { code: "invalid_credentials" },
            });
            expect(yield* Effect.result(auth.session(previous.accessToken))).toMatchObject({
              failure: { code: "invalid_session" },
            });
            expect(yield* db`SELECT 1 FROM ws_connect_sessions`).toEqual([]);
          }),
        ),
    );

    it.live.each(["code", "ticket"] as const)(
      "consumes an invitation %s once across two PostgreSQL connections",
      (kind) =>
        withDatabase(
          Effect.gen(function* () {
            const first = yield* makeAuth;
            const second = yield* makeAuth;
            const { $client: sql } = yield* RelayDb.RelayDb;
            yield* first.bootstrapAdmin(admin);
            const { accessToken } = yield* first.login(admin);
            const { invitation, code } = yield* first.issueInvitation(accessToken, {
              purpose: "activate",
              username: member.username,
            });
            const grant = kind === "ticket" ? yield* first.redeemInvitation(code) : undefined;
            const ready = yield* Queue.unbounded<number>();
            const start = yield* Deferred.make<void>();
            const decided = yield* Deferred.make<boolean>();
            const commit = yield* Deferred.make<void>();
            const contenders = yield* Effect.forEach([first, second], (auth) => {
              const consume = grant
                ? auth.completeActivation(grant.ticket, initial).pipe(Effect.asVoid)
                : auth.redeemInvitation(code).pipe(Effect.asVoid);
              return sql
                .withTransaction(
                  Effect.gen(function* () {
                    const [backend] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
                    if (!backend) return yield* Effect.die("Expected a PostgreSQL backend ID");
                    yield* Queue.offer(ready, backend.pid);
                    yield* Deferred.await(start);
                    const outcome = yield* Effect.result(consume);
                    yield* Deferred.succeed(decided, Result.isSuccess(outcome));
                    if (Result.isSuccess(outcome)) yield* Deferred.await(commit);
                    return outcome;
                  }),
                )
                .pipe(Effect.forkScoped);
            });
            const firstPid = yield* Queue.take(ready);
            const secondPid = yield* Queue.take(ready);
            expect(firstPid).not.toBe(secondPid);
            yield* Deferred.succeed(start, undefined);
            yield* Effect.gen(function* () {
              expect(yield* Deferred.await(decided)).toBe(true);
              expect(
                yield* Effect.result(sql`
                SELECT 1 FROM ws_connect_users WHERE user_id = ${invitation.userId} FOR UPDATE NOWAIT
              `),
              ).toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
            }).pipe(Effect.ensuring(Deferred.succeed(commit, undefined)));
            const outcomes = yield* Effect.forEach(contenders, Fiber.join);
            expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
            expect(outcomes.filter(Result.isFailure)).toMatchObject([
              {
                failure: {
                  code: kind === "code" ? "invalid_invitation" : "invalid_activation_ticket",
                },
              },
            ]);
            const sessions =
              yield* sql`SELECT 1 FROM ws_connect_sessions WHERE user_id = ${invitation.userId}`;
            expect(sessions).toHaveLength(kind === "ticket" ? 1 : 0);
          }),
        ),
    );

    it.live("rejects activation that waits behind account closure in PostgreSQL", () =>
      withDatabase(
        Effect.gen(function* () {
          const auth = yield* makeAuth;
          const { $client: sql } = yield* RelayDb.RelayDb;
          yield* auth.bootstrapAdmin(admin);
          const { accessToken } = yield* auth.login(admin);
          const { invitation, code } = yield* auth.issueInvitation(accessToken, {
            purpose: "activate",
            username: member.username,
          });
          const { ticket } = yield* auth.redeemInvitation(code);
          const { userId } = invitation;
          const closed = yield* Deferred.make<number>();
          const commit = yield* Deferred.make<void>();
          const attempting = yield* Deferred.make<number>();
          const closure = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [backend] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
                if (!backend) return yield* Effect.die("Expected a PostgreSQL backend ID");
                const account = yield* auth.closeUser(accessToken, userId);
                yield* Deferred.succeed(closed, backend.pid);
                yield* Deferred.await(commit);
                return account;
              }),
            )
            .pipe(Effect.forkScoped);
          const closedPid = yield* Effect.raceFirst(
            Deferred.await(closed),
            Fiber.join(closure).pipe(
              Effect.andThen(Effect.die("Closure ended before its lock was inspected")),
            ),
          );
          const activation = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [backend] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
                if (!backend) return yield* Effect.die("Expected a PostgreSQL backend ID");
                return yield* auth.completeActivation(ticket, initial).pipe(
                  Effect.asVoid,
                  Effect.provideService(Statement.CurrentTransformer, (statement) =>
                    statement.compile()[0].toLowerCase().includes("for update")
                      ? Deferred.succeed(attempting, backend.pid).pipe(Effect.as(statement))
                      : Effect.succeed(statement),
                  ),
                  Effect.result,
                );
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Effect.gen(function* () {
            const activatingPid = yield* Effect.raceFirst(
              Deferred.await(attempting),
              Fiber.join(activation).pipe(
                Effect.andThen(Effect.die("Activation did not reach the account lock")),
              ),
            );
            expect(activatingPid).not.toBe(closedPid);
            expect(
              yield* Effect.result(sql`
              SELECT 1 FROM ws_connect_users WHERE user_id = ${userId} FOR UPDATE NOWAIT
            `),
            ).toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
          }).pipe(Effect.ensuring(Deferred.succeed(commit, undefined)));
          expect(yield* Fiber.join(closure)).toMatchObject({ userId, libraryDisposition: "kept" });
          expect(yield* Fiber.join(activation)).toMatchObject({
            failure: { code: "invalid_activation_ticket" },
          });
          expect(yield* sql`SELECT 1 FROM ws_connect_sessions WHERE user_id = ${userId}`).toEqual(
            [],
          );
          expect(
            yield* sql`SELECT 1 FROM ws_connect_team_members WHERE user_id = ${userId}`,
          ).toEqual([]);
        }),
      ),
    );
  }

  it.live("commits only one bootstrap across competing service instances", () =>
    withDatabase(
      Effect.gen(function* () {
        const first = yield* makeAuth;
        const second = yield* makeAuth;
        const attempts = yield* Effect.all(
          [
            Effect.result(first.bootstrapAdmin(admin)),
            Effect.result(second.bootstrapAdmin({ ...admin, username: "other-admin" })),
          ],
          { concurrency: "unbounded" },
        );
        const accounts = attempts.flatMap((outcome) =>
          Result.isSuccess(outcome) ? [outcome.success] : [],
        );
        expect(accounts.map((account) => account.role)).toEqual(["admin"]);
        expect(
          attempts.flatMap((outcome) => (Result.isFailure(outcome) ? [outcome.failure] : [])),
        ).toMatchObject([{ code: "bootstrap_already_completed" }]);
        const { $client: sql } = yield* RelayDb.RelayDb;
        expect(
          yield* sql`
          SELECT teams.id, members.user_id, members.role FROM ws_connect_teams AS teams
          JOIN ws_connect_team_members AS members ON members.team_id = teams.id
          WHERE teams.legacy_default AND teams.archived_at IS NULL
        `,
        ).toEqual([{ id: expect.any(String), user_id: accounts[0]?.userId, role: "admin" }]);
      }),
    ),
  );

  it.live("rechecks real roles, keeps accounts and only session digests in PostgreSQL", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const operator = yield* auth.bootstrapAdmin(admin);
        const adminSession = yield* auth.login(admin);
        const memberSession = yield* activateTestUser(auth, adminSession.accessToken, member);
        const created = { ...memberSession.account, enabled: true };
        const freshAuth = yield* makeAuth;
        const freshSession = yield* freshAuth.session(memberSession.accessToken);
        expect(freshSession.account).toEqual({
          userId: created.userId,
          username: member.username,
          role: "member",
        });
        expect(created.userId).not.toBe(member.username);
        expect(
          yield* Effect.result(freshAuth.session(Redacted.make(operator.userId))),
        ).toMatchObject({
          failure: { code: "invalid_session" },
        });
        expect(
          yield* Effect.result(
            freshAuth.issueInvitation(memberSession.accessToken, {
              purpose: "activate",
              username: admin.username,
            }),
          ),
        ).toMatchObject({
          failure: { code: "admin_required" },
        });
        expect(yield* freshAuth.listUsers(adminSession.accessToken)).toEqual([
          { ...operator, enabled: true },
          created,
        ]);
        const db = yield* RelayDb.RelayDb;
        expect(
          yield* db.$client`
          SELECT role FROM ws_connect_team_members WHERE user_id = ${created.userId}
        `,
        ).toEqual([{ role: "member" }]);
        const [row] = yield* db.$client<{ readonly matches: boolean }>`
          SELECT (count(*) = 2 AND bool_and(length(token_digest) = 64 AND token_digest <> ${Redacted.value(memberSession.accessToken)})) AS matches
          FROM ws_connect_sessions
        `;
        expect(row?.matches).toBe(true);
      }),
    ),
  );

  it.live("rejects expired, revoked and superseded invitation credentials", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const { $client: sql } = yield* RelayDb.RelayDb;
        yield* auth.bootstrapAdmin(admin);
        const { accessToken } = yield* auth.login(admin);
        const first = yield* auth.issueInvitation(accessToken, {
          purpose: "activate",
          username: member.username,
        });
        const { userId } = first.invitation;
        const reissue = auth.issueInvitation(accessToken, { purpose: "activate", userId });

        expect(yield* auth.listUsers(accessToken)).toHaveLength(1);
        expect(yield* Effect.result(auth.setUserRole(accessToken, userId, "admin"))).toMatchObject({
          failure: { code: "user_not_found" },
        });
        expect(yield* Effect.result(auth.setUserStatus(accessToken, userId, true))).toMatchObject({
          failure: { code: "user_not_found" },
        });
        expect(yield* sql`SELECT 1 FROM ws_connect_team_members WHERE user_id = ${userId}`).toEqual(
          [],
        );
        const pendingUsername = "renamed-pending";
        expect(yield* auth.updateUser(accessToken, userId, { username: pendingUsername })).toEqual({
          userId,
          username: pendingUsername,
          enabled: false,
          role: "member",
        });
        const [stored] = yield* sql<{ code_digest: string; issued_by: string }>`
          SELECT code_digest, issued_by FROM ws_connect_invitations WHERE user_id = ${userId}
        `;
        expect(stored?.issued_by === (yield* auth.session(accessToken)).account.userId).toBe(true);
        expect(
          !!stored &&
            /^[0-9a-f]{64}$/u.test(stored.code_digest) &&
            stored.code_digest !== Redacted.value(first.code),
        ).toBe(true);
        yield* sql`UPDATE ws_connect_invitations SET expires_at = '2000-01-01' WHERE user_id = ${userId}`;
        expect(yield* Effect.result(auth.redeemInvitation(first.code))).toMatchObject({
          failure: { code: "invalid_invitation" },
        });

        const second = yield* reissue;
        const { ticket: expiredTicket } = yield* auth.redeemInvitation(second.code);
        const [redeemed] = yield* sql<{ ticket_digest: string; correct_lifetime: boolean }>`
          SELECT ticket_digest, ticket_expires_at - redeemed_at = interval '10 minutes' AS correct_lifetime
          FROM ws_connect_invitations WHERE user_id = ${userId}
        `;
        expect(
          !!redeemed &&
            redeemed.correct_lifetime &&
            /^[0-9a-f]{64}$/u.test(redeemed.ticket_digest) &&
            redeemed.ticket_digest !== Redacted.value(expiredTicket),
        ).toBe(true);
        yield* sql`UPDATE ws_connect_invitations SET ticket_expires_at = '2000-01-01' WHERE user_id = ${userId}`;
        expect(yield* Effect.result(auth.completeActivation(expiredTicket, initial))).toMatchObject(
          {
            failure: { code: "invalid_activation_ticket" },
          },
        );

        const third = yield* reissue;
        const { ticket: replacedTicket } = yield* auth.redeemInvitation(third.code);
        const fourth = yield* reissue;
        expect(
          yield* Effect.result(auth.completeActivation(replacedTicket, initial)),
        ).toMatchObject({
          failure: { code: "invalid_activation_ticket" },
        });
        yield* auth.revokeInvitation(accessToken, third.invitation.invitationId);
        const { ticket: revokedTicket } = yield* auth.redeemInvitation(fourth.code);
        yield* auth.revokeInvitation(accessToken, fourth.invitation.invitationId);
        expect(yield* Effect.result(auth.completeActivation(revokedTicket, initial))).toMatchObject(
          {
            failure: { code: "invalid_activation_ticket" },
          },
        );
        expect(yield* auth.listInvitations(accessToken)).toEqual({
          pendingUsers: [{ userId, username: pendingUsername }],
          invitations: [],
        });
        const fifth = yield* reissue;
        const { ticket } = yield* auth.redeemInvitation(fifth.code);
        const activated = yield* auth.completeActivation(ticket, initial);
        expect(activated.account).toEqual({ userId, username: pendingUsername, role: "member" });
        const [record] = yield* sql<{ actions: string[]; details: string }>`
          SELECT array_agg(DISTINCT action::text) AS actions, string_agg(details::text, ' ') AS details
          FROM ws_connect_audit_events
          WHERE target_id = ${userId} OR details ->> 'accountId' = ${userId}
        `;
        expect(record?.actions).toEqual(
          expect.arrayContaining([
            "invitation.issue",
            "invitation.redeem",
            "invitation.revoke",
            "account.activate",
          ]),
        );
        for (const secret of [first.code, revokedTicket, ticket, initial, activated.accessToken]) {
          expect(record?.details.includes(Redacted.value(secret))).toBe(false);
        }
      }),
    ),
  );

  it.live(
    "rotates only the winning password change and revokes reset, disabled, expired, and logged-out sessions",
    () =>
      withDatabase(
        Effect.gen(function* () {
          const auth = yield* makeAuth;
          yield* auth.bootstrapAdmin(admin);
          const adminSession = yield* auth.login(admin);
          const first = yield* activateTestUser(auth, adminSession.accessToken, member);
          const { userId } = first.account;
          const second = yield* auth.login(member);
          const change = { currentPassword: initial, newPassword: replacement };
          const changed = yield* Effect.all(
            [
              Effect.result(auth.changePassword(first.accessToken, change)),
              Effect.result(auth.changePassword(second.accessToken, change)),
            ],
            { concurrency: "unbounded" },
          );
          const winners = changed.flatMap((outcome) =>
            Result.isSuccess(outcome) ? [outcome.success] : [],
          );
          expect(winners).toHaveLength(1);
          const [winner] = winners;
          if (!winner) throw new Error("Expected a completed password change");
          expect((yield* auth.session(winner.accessToken)).account.userId).toBe(userId);
          for (const token of [first.accessToken, second.accessToken]) {
            expect(yield* Effect.result(auth.session(token))).toMatchObject({
              failure: { code: "invalid_session" },
            });
          }
          const { code } = yield* auth.issueInvitation(adminSession.accessToken, {
            purpose: "reset",
            userId,
          });
          const { ticket } = yield* auth.redeemInvitation(code);
          expect((yield* auth.session(winner.accessToken)).account.userId).toBe(userId);
          const afterReset = yield* auth.completeActivation(ticket, reset);
          const { $client: database } = yield* RelayDb.RelayDb;
          const accountAuthority = database`
            SELECT admitted_incarnation, recovered_incarnation, auth_epoch::int FROM ws_vault_accounts
            WHERE user_id = ${userId}
          `;
          expect(yield* accountAuthority).toEqual([
            { admitted_incarnation: null, recovered_incarnation: null, auth_epoch: 2 },
          ]);
          yield* database`
            UPDATE ws_vault_accounts SET admitted_incarnation = (SELECT restore_incarnation FROM ws_vault_state)
            WHERE user_id = ${userId}
          `;
          expect(yield* Effect.result(auth.session(winner.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          expect(
            yield* Effect.result(auth.login({ username: member.username, password: replacement })),
          ).toMatchObject({
            failure: { code: "invalid_credentials" },
          });
          yield* auth.setUserStatus(adminSession.accessToken, userId, false);
          expect(yield* accountAuthority).toEqual([
            { admitted_incarnation: null, recovered_incarnation: null, auth_epoch: 3 },
          ]);
          expect(
            yield* Effect.result(auth.login({ username: member.username, password: reset })),
          ).toMatchObject({
            failure: { code: "invalid_credentials" },
          });
          yield* auth.setUserStatus(adminSession.accessToken, userId, true);
          expect(yield* Effect.result(auth.session(afterReset.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          const afterEnable = yield* auth.login({ username: member.username, password: reset });
          yield* auth.logout(afterEnable.accessToken);
          expect(yield* Effect.result(auth.session(afterEnable.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          const beforeExpiry = yield* auth.login({ username: member.username, password: reset });
          const db = yield* RelayDb.RelayDb;
          yield* db.execute(
            sql`UPDATE ws_connect_sessions SET expires_at = '2000-01-01' WHERE user_id = ${userId}`,
          );
          expect(yield* Effect.result(auth.session(beforeExpiry.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          yield* auth.pruneExpiredSessions;
          const [row] = yield* db.$client<{
            readonly count: number;
          }>`SELECT COUNT(*)::integer FROM ws_connect_sessions`;
          expect(row?.count).toBe(1);
          const beforeClosure = yield* auth.login({ username: member.username, password: reset });
          yield* auth.closeUser(adminSession.accessToken, userId);
          yield* auth.closeUser(adminSession.accessToken, userId);
          expect(yield* accountAuthority).toEqual([
            { admitted_incarnation: null, recovered_incarnation: null, auth_epoch: 4 },
          ]);
          expect(yield* Effect.result(auth.session(beforeClosure.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
        }),
      ),
  );

  it.live("recovers only the administrator password and revokes every admin session", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const { $client: db } = yield* RelayDb.RelayDb;
        const operator = yield* auth.bootstrapAdmin(admin);
        const first = yield* auth.login(admin);
        const second = yield* auth.login(admin);
        const signedInMember = yield* activateTestUser(auth, first.accessToken, member);
        const disabled = yield* activateTestUser(auth, first.accessToken, {
          ...member,
          username: "test-disabled-admin",
        });
        const closed = yield* activateTestUser(auth, first.accessToken, {
          ...member,
          username: "test-closed-admin",
        });
        yield* auth.setUserRole(first.accessToken, disabled.account.userId, "admin");
        yield* auth.setUserStatus(first.accessToken, disabled.account.userId, false);
        yield* auth.setUserRole(first.accessToken, closed.account.userId, "admin");
        yield* auth.closeUser(first.accessToken, closed.account.userId);

        const ineligible = "WS Connect password recovery requires an active administrator account.";
        for (const [username, message] of [
          ["test-unknown", "No WS Connect account matches that username."],
          [member.username, ineligible],
          [disabled.account.username, ineligible],
          [closed.account.username, ineligible],
        ] as const) {
          const result = yield* Effect.result(
            auth.resetAdminPassword({ username, password: reset }),
          );
          expect(
            Result.isFailure(result) ? adminPasswordRecoveryMessage(result.failure) : null,
          ).toBe(message);
        }
        expect(
          yield* Effect.result(
            auth.resetAdminPassword({ ...admin, password: Redacted.make("too short") }),
          ),
        ).toMatchObject({ failure: { code: "invalid_input" } });
        expect((yield* auth.session(first.accessToken)).account).toEqual(operator);

        yield* db`
          INSERT INTO ws_vault_accounts (user_id, admitted_incarnation, recovered_incarnation, auth_epoch)
          SELECT ${operator.userId}, restore_incarnation, restore_incarnation, 7 FROM ws_vault_state
        `;
        yield* auth.resetAdminPassword({ ...admin, password: reset });
        expect(
          yield* db`
          SELECT admitted_incarnation, recovered_incarnation, auth_epoch::int FROM ws_vault_accounts
          WHERE user_id = ${operator.userId}
        `,
        ).toEqual([{ admitted_incarnation: null, recovered_incarnation: null, auth_epoch: 8 }]);
        expect(yield* db`SELECT action FROM ws_vault_audit_events`).toEqual([]);
        for (const token of [first.accessToken, second.accessToken]) {
          expect(yield* Effect.result(auth.session(token))).toMatchObject({
            failure: { code: "invalid_session" },
          });
        }
        expect(yield* Effect.result(auth.login(admin))).toMatchObject({
          failure: { code: "invalid_credentials" },
        });
        expect((yield* auth.login({ ...admin, password: reset })).account).toEqual(operator);
        expect((yield* auth.session(signedInMember.accessToken)).account.userId).toBe(
          signedInMember.account.userId,
        );
        expect((yield* auth.login(member)).account.userId).toBe(signedInMember.account.userId);
        expect(
          yield* db`
          SELECT actor_id, target_id, details FROM ws_connect_audit_events
          WHERE action = 'account.recover'
        `,
        ).toEqual([
          { actor_id: null, target_id: operator.userId, details: { sessionsRevoked: 2 } },
        ]);
      }),
    ),
  );

  it.effect("reports the missing quarantine target for a reset in recovery", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        yield* auth.bootstrapAdmin(admin);
        yield* VaultRecovery.fenceRestoredAuthority();
        const result = yield* Effect.result(auth.resetAdminPassword({ ...admin, password: reset }));
        expect(Result.isFailure(result) && adminPasswordRecoveryMessage(result.failure)).toBe(
          "Reset inside recovery requires the quarantine database login.",
        );
      }),
    ),
  );

  it.effect("blocks base credentials in recovery and keeps ready auth statement counts", () =>
    withDatabase(
      Effect.gen(function* () {
        const { $client: db } = yield* RelayDb.RelayDb;
        const auth = yield* makeAuth;
        yield* auth.bootstrapAdmin(admin);
        yield* db`
          INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
          VALUES ('00000000-0000-4000-a000-000000000022', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))
        `;
        yield* db`
          UPDATE ws_vault_state SET lifecycle = 'ready', kek_generation = 1,
            active_kek_id = '00000000-0000-4000-a000-000000000022'
        `;
        const login = yield* withStatements(auth.login(admin));
        expect(login.statements).toHaveLength(3);
        expect(
          login.statements.some((statement) => /ws_vault_state.*for share/isu.test(statement)),
        ).toBe(true);
        yield* auth.awaitAuditCleanup;
        const check = yield* withStatements(auth.session(login.result.accessToken));
        expect(check.statements).toHaveLength(1);
        const sessions = yield* withStatements(auth.listSessions(login.result.accessToken));
        expect(sessions.statements).toHaveLength(4);
        const displayName = yield* withStatements(
          auth.setDisplayName(login.result.accessToken, { displayName: "Statement count fixture" }),
        );
        expect(displayName.statements).toHaveLength(5);
        const actorHasVerifier = yield* auth.withAccountSession(
          login.result.accessToken,
          { lock: "share" },
          ({ actor }) => Effect.succeed(Object.hasOwn(actor, "passwordHash")),
        );
        expect(actorHasVerifier).toBe(false);
        const changed = yield* withStatements(
          auth.changePassword(login.result.accessToken, {
            currentPassword: initial,
            newPassword: replacement,
          }),
        );
        expect(changed.statements).toHaveLength(9);
        expect(
          changed.statements.some((statement) => /ws_vault_state.*for share/isu.test(statement)),
        ).toBe(true);

        const { code } = yield* auth.issueInvitation(changed.result.accessToken, {
          purpose: "activate",
          username: "test-pending",
        });
        const { code: secondCode } = yield* auth.issueInvitation(changed.result.accessToken, {
          purpose: "activate",
          username: "test-other-pending",
        });
        const { ticket } = yield* auth.redeemInvitation(secondCode);
        yield* db`UPDATE ws_vault_state SET lifecycle = 'recovery'`;
        expect(yield* Effect.result(auth.login({ ...admin, password: replacement }))).toMatchObject(
          {
            failure: { code: "invalid_credentials" },
          },
        );
        expect(yield* Effect.result(auth.session(changed.result.accessToken))).toMatchObject({
          failure: { code: "invalid_session" },
        });
        expect(yield* Effect.result(auth.redeemInvitation(code))).toMatchObject({
          failure: { code: "invalid_invitation" },
        });
        expect(yield* Effect.result(auth.authorizeActivation(ticket))).toMatchObject({
          failure: { code: "invalid_activation_ticket" },
        });
        expect(yield* Effect.result(auth.completeActivation(ticket, initial))).toMatchObject({
          failure: { code: "invalid_activation_ticket" },
        });
        expect(yield* db`SELECT count(*)::int AS count FROM ws_connect_sessions`).toEqual([
          { count: 1 },
        ]);
      }),
    ),
  );

  it.effect("bounds in-flight login work without holding the authenticated password capacity", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        yield* auth.bootstrapAdmin(admin);
        const signedIn = yield* auth.login(admin);
        const memberSession = yield* activateTestUser(auth, signedIn.accessToken, member);
        const memberUser = memberSession.account;
        const querying = yield* Deferred.make<void>();
        const pending = yield* auth.login({ ...member, username: "test-unknown" }).pipe(
          Effect.provideService(Statement.CurrentTransformer, () =>
            Deferred.succeed(querying, undefined).pipe(Effect.andThen(Effect.never)),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(querying);

        expect(yield* Effect.result(auth.login(member))).toMatchObject({
          failure: { code: "rate_limited", retryAfterSeconds: 1 },
        });
        const [created, changed] = yield* Effect.all(
          [
            auth.issueInvitation(signedIn.accessToken, {
              purpose: "activate",
              username: "test-other",
            }),
            auth.changePassword(memberSession.accessToken, {
              currentPassword: initial,
              newPassword: replacement,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(created.invitation.username).toBe("test-other");
        expect(changed.account.userId).toBe(memberUser.userId);
        yield* Fiber.interrupt(pending);
        expect((yield* auth.login({ ...member, password: replacement })).account.userId).toBe(
          memberUser.userId,
        );
      }),
    ),
  );
});
