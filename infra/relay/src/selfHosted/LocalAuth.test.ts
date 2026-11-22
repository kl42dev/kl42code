import { describe, expect, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Statement from "effect/sql/Statement";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { layerTestDatabase } from "./testDatabase.ts";

const initial = Redacted.make("test initial passphrase");
const replacement = Redacted.make("test replacement passphrase");
const reset = Redacted.make("test reset passphrase");
const admin = { username: "test-admin", password: initial };
const member = { username: "test-member", password: initial };

const withDatabase = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Database.migrate.pipe(Effect.andThen(test), Effect.provide(layerTestDatabase));

const makeAuth = Effect.service(LocalAuth.LocalAuth).pipe(Effect.provide(LocalAuth.layer));

describe("LocalAuth", () => {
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
      }),
    ),
  );

  it.live("rechecks real roles, keeps accounts and only session digests in PostgreSQL", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const operator = yield* auth.bootstrapAdmin(admin);
        const adminSession = yield* auth.login(admin);
        const created = yield* auth.createUser(adminSession.accessToken, member);
        const memberSession = yield* auth.login(member);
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
          yield* Effect.result(freshAuth.createUser(memberSession.accessToken, admin)),
        ).toMatchObject({
          failure: { code: "admin_required" },
        });
        expect(yield* freshAuth.listUsers(adminSession.accessToken)).toEqual([
          { ...operator, enabled: true },
          created,
        ]);
        const db = yield* RelayDb.RelayDb;
        const [row] = yield* db.$client<{ readonly matches: boolean }>`
          SELECT (count(*) = 2 AND bool_and(length(token_digest) = 64 AND token_digest <> ${Redacted.value(memberSession.accessToken)})) AS matches
          FROM ws_connect_sessions
        `;
        expect(row?.matches).toBe(true);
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
          const { userId } = yield* auth.createUser(adminSession.accessToken, member);
          const first = yield* auth.login(member);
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
          yield* auth.resetPassword(adminSession.accessToken, userId, reset);
          expect(yield* Effect.result(auth.session(winner.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          expect(
            yield* Effect.result(auth.login({ username: member.username, password: replacement })),
          ).toMatchObject({
            failure: { code: "invalid_credentials" },
          });
          const afterReset = yield* auth.login({ username: member.username, password: reset });
          yield* auth.setUserStatus(adminSession.accessToken, userId, false);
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
        }),
      ),
  );

  it.live("recovers only the administrator password and revokes every admin session", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        const operator = yield* auth.bootstrapAdmin(admin);
        const first = yield* auth.login(admin);
        const second = yield* auth.login(admin);
        const created = yield* auth.createUser(first.accessToken, member);
        const signedInMember = yield* auth.login(member);

        expect(
          yield* Effect.result(auth.resetAdminPassword({ ...member, password: reset })),
        ).toMatchObject({ failure: { code: "admin_required" } });
        expect(
          yield* Effect.result(
            auth.resetAdminPassword({ username: "test-unknown", password: reset }),
          ),
        ).toMatchObject({ failure: { code: "user_not_found" } });
        expect(
          yield* Effect.result(
            auth.resetAdminPassword({ ...admin, password: Redacted.make("too short") }),
          ),
        ).toMatchObject({ failure: { code: "invalid_input" } });
        expect((yield* auth.session(first.accessToken)).account).toEqual(operator);

        yield* auth.resetAdminPassword({ ...admin, password: reset });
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
          created.userId,
        );
        expect((yield* auth.login(member)).account.userId).toBe(created.userId);
      }),
    ),
  );

  it.effect("bounds in-flight login work without holding the authenticated password capacity", () =>
    withDatabase(
      Effect.gen(function* () {
        const auth = yield* makeAuth;
        yield* auth.bootstrapAdmin(admin);
        const signedIn = yield* auth.login(admin);
        const memberUser = yield* auth.createUser(signedIn.accessToken, member);
        const memberSession = yield* auth.login(member);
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
            auth.createUser(signedIn.accessToken, { ...member, username: "test-other" }),
            auth.changePassword(memberSession.accessToken, {
              currentPassword: initial,
              newPassword: replacement,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(created.username).toBe("test-other");
        expect(changed.account.userId).toBe(memberUser.userId);
        yield* auth.resetPassword(signedIn.accessToken, memberUser.userId, reset);
        yield* Fiber.interrupt(pending);
        expect((yield* auth.login({ ...member, password: reset })).account.userId).toBe(
          memberUser.userId,
        );
      }),
    ),
  );
});
