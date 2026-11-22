// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node provides scrypt and constant-time digest comparison.
import * as NodeCrypto from "node:crypto";

import {
  WsConnectAccessToken,
  type WsConnectAccount,
  type WsConnectAdminUser,
  type WsConnectAuthResponse,
  WsConnectNewPassword,
  WsConnectPassword,
  WsConnectRole,
  type WsConnectSessionResponse,
  WsConnectUserId,
  WsConnectUsername,
} from "@t3tools/contracts/wsConnectAuth";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { isSqlError } from "effect/sql/SqlError";

import * as RelayDb from "../db.ts";
import { wsConnectSessions, wsConnectUsers } from "../persistence/wsConnectAuthSchema.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";
import {
  type LockedAccount,
  lockAccounts,
  lockInstallation,
  requireAccountCanLoseAdminAccess,
  requireInstallationAdmin,
  requireOtherInstallationAdmin,
} from "./AdminGuard.ts";
import { type Failure, LocalAuthError, LocalAuthSystemError, persisted } from "./AuthErrors.ts";
import { type AuditEvent, appendAuditEvent } from "./AuditRecord.ts";
import { activeLegacyTeam } from "./LegacyTeam.ts";

export { type Failure, LocalAuthError } from "./AuthErrors.ts";

type Secret = Redacted.Redacted<string>;
type PasswordLogin = { readonly username: string; readonly password: Secret };
type PasswordChange = { readonly currentPassword: Secret; readonly newPassword: Secret };
type SessionGrant = Omit<WsConnectAuthResponse, "accessToken"> & { readonly accessToken: Secret };
type AccountLock = { readonly lock: "share" | "update"; readonly subjectId?: string };
type LockedSessionAccounts = {
  readonly actor: LockedAccount;
  readonly subject: LockedAccount | undefined;
};

export class SelfHostedPrincipal extends Context.Service<
  SelfHostedPrincipal,
  Pick<WsConnectAccount, "userId" | "role">
>()("t3code-relay/selfHosted/LocalAuth/SelfHostedPrincipal") {}

export class LocalAuth extends Context.Service<
  LocalAuth,
  {
    readonly bootstrapAdmin: (input: PasswordLogin) => Effect.Effect<WsConnectAccount, Failure>;
    readonly resetAdminPassword: (input: PasswordLogin) => Effect.Effect<void, Failure>;
    readonly login: (input: PasswordLogin) => Effect.Effect<SessionGrant, Failure>;
    readonly session: (token: Secret) => Effect.Effect<WsConnectSessionResponse, Failure>;
    readonly withAccountSession: <A, E, R>(
      token: Secret,
      options: AccountLock,
      use: (accounts: LockedSessionAccounts) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | Failure, R>;
    readonly logout: (token: Secret) => Effect.Effect<void, Failure>;
    readonly changePassword: (
      token: Secret,
      input: PasswordChange,
    ) => Effect.Effect<SessionGrant, Failure>;
    readonly listUsers: (
      token: Secret,
    ) => Effect.Effect<ReadonlyArray<WsConnectAdminUser>, Failure>;
    readonly createUser: (
      token: Secret,
      input: PasswordLogin,
    ) => Effect.Effect<WsConnectAdminUser, Failure>;
    readonly resetPassword: (
      token: Secret,
      userId: string,
      newPassword: Secret,
    ) => Effect.Effect<void, Failure>;
    readonly setUserStatus: (
      token: Secret,
      userId: string,
      enabled: boolean,
    ) => Effect.Effect<WsConnectAdminUser, Failure>;
    readonly setUserRole: (
      token: Secret,
      userId: string,
      role: WsConnectRole,
    ) => Effect.Effect<WsConnectAdminUser, Failure>;
    readonly pruneExpiredSessions: Effect.Effect<void, LocalAuthSystemError>;
  }
>()("t3code-relay/selfHosted/LocalAuth") {}

const isUsername = Schema.is(WsConnectUsername);
const isPassword = Schema.is(WsConnectPassword);
const isNewPassword = Schema.is(WsConnectNewPassword);
const isAccessToken = Schema.is(WsConnectAccessToken);
const isUserId = Schema.is(WsConnectUserId);
const isRole = Schema.is(WsConnectRole);

const { userId, username, role, enabled } = wsConnectUsers;
const accountColumns = { userId, username, role };
const userColumns = { ...accountColumns, enabled };
const timeOfStatement = sql`statement_timestamp()`;

const accountView = ({ userId, username, role }: WsConnectAccount): WsConnectAccount => ({
  userId,
  username,
  role,
});
const userView = (account: WsConnectAdminUser): WsConnectAdminUser => ({
  ...accountView(account),
  enabled: account.enabled,
});

const digestToken = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");

const derivePassword = Effect.fn("wsConnect.auth.scrypt")(function* (
  password: Secret,
  salt: Buffer,
) {
  // Node cannot cancel scrypt. An aborted request must keep its concurrency permit until it finishes.
  return yield* Effect.tryPromise({
    try: () =>
      new Promise<Buffer>((resolve, reject) => {
        NodeCrypto.scrypt(
          Redacted.value(password),
          salt,
          32,
          { N: 32_768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 },
          (error, key) => (error ? reject(error) : resolve(key)),
        );
      }),
    catch: (cause) => new LocalAuthSystemError({ operation: "scrypt", cause }),
  }).pipe(Effect.uninterruptible);
});

const hashPassword = Effect.fn("wsConnect.auth.hashPassword")(function* (password: Secret) {
  const salt = NodeCrypto.randomBytes(16);
  const hash = yield* derivePassword(password, salt);
  return `scrypt-v1:${salt.toString("base64url")}:${hash.toString("base64url")}`;
});

const verifyPassword = Effect.fn("wsConnect.auth.verifyPassword")(function* (
  password: Secret,
  record: string,
) {
  const [version, salt, digest] = record.split(":");
  if (version !== "scrypt-v1" || !salt || !digest) return false;
  const expected = Buffer.from(digest, "base64url");
  const derived = yield* derivePassword(password, Buffer.from(salt, "base64url"));
  return expected.length === derived.length && NodeCrypto.timingSafeEqual(expected, derived);
});

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const loginWork = yield* Semaphore.make(1);
  const passwordWork = yield* Semaphore.make(2);
  const sessionLookups = yield* Semaphore.make(8);
  const dummyHash = `scrypt-v1:${NodeCrypto.randomBytes(16).toString("base64url")}:${NodeCrypto.randomBytes(32).toString("base64url")}`;
  const attempts = new Map<string, number>();
  let windowStart = 0;
  let windowAttempts = 0;

  const withPasswordAttempt = Effect.fn("wsConnect.auth.passwordAttempt")(function* <A, E, R>(
    key: string,
    operation: Effect.Effect<A, E, R>,
  ) {
    const started = yield* passwordWork.withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now < windowStart || now - windowStart >= 60_000) {
          windowStart = now;
          windowAttempts = 0;
          attempts.clear();
        }
        const prior = attempts.get(key) ?? 0;
        if (prior >= 8 || windowAttempts >= 60) {
          return yield* new LocalAuthError({ code: "rate_limited" });
        }
        attempts.set(key, prior + 1);
        windowAttempts++;
        return yield* operation;
      }),
    );
    if (Option.isNone(started)) return yield* new LocalAuthError({ code: "rate_limited" });
    return started.value;
  });

  const lookupSession = Effect.fn("wsConnect.auth.lookupSession")(function* (digest: string) {
    const [record] = yield* db
      .select({ ...accountColumns, expiresAt: wsConnectSessions.expiresAt })
      .from(wsConnectSessions)
      .innerJoin(wsConnectUsers, eq(wsConnectSessions.userId, wsConnectUsers.userId))
      .where(
        and(
          eq(wsConnectSessions.tokenDigest, digest),
          eq(wsConnectUsers.enabled, true),
          gt(wsConnectSessions.expiresAt, timeOfStatement),
        ),
      );
    if (!record) return yield* new LocalAuthError({ code: "invalid_session" });
    return { account: accountView(record), expiresAt: record.expiresAt.toISOString() };
  });

  const authenticate = Effect.fn("wsConnect.auth.authenticate")(function* (token: Secret) {
    const value = Redacted.value(token);
    if (!isAccessToken(value)) return yield* new LocalAuthError({ code: "invalid_session" });
    const digest = digestToken(value);
    const result = yield* sessionLookups.withPermitsIfAvailable(1)(lookupSession(digest));
    if (Option.isNone(result)) return yield* new LocalAuthError({ code: "rate_limited" });
    return { ...result.value, digest };
  });

  const withLockedAccounts = Effect.fn("wsConnect.auth.withLockedAccounts")(function* <A, E, R>(
    identity: { readonly account: WsConnectAccount; readonly digest: string },
    options: AccountLock,
    use: (accounts: LockedSessionAccounts) => Effect.Effect<A, E, R>,
  ) {
    const actorId = identity.account.userId;
    const subjectId = options.subjectId?.toLowerCase();
    if (subjectId !== undefined && !isUserId(subjectId)) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    return yield* db.$client
      .withTransaction(
        Effect.gen(function* () {
          if (options.lock === "update") yield* lockInstallation(db);
          const accounts = yield* lockAccounts(
            db,
            subjectId === undefined ? [actorId] : [actorId, subjectId],
            options.lock,
          ).pipe(persisted("accountSession"));
          const actor = accounts.find((account) => account.userId === actorId);
          if (!actor?.enabled) return yield* new LocalAuthError({ code: "invalid_session" });
          yield* lookupSession(identity.digest).pipe(persisted("accountSession"));
          return yield* use({
            actor,
            subject: accounts.find((account) => account.userId === subjectId),
          });
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isSqlError(cause)
            ? new LocalAuthSystemError({ operation: "accountSession", cause })
            : cause,
        ),
      );
  });

  const withAccountSession = Effect.fn("wsConnect.auth.withAccountSession")(function* <A, E, R>(
    token: Secret,
    options: AccountLock,
    use: (accounts: LockedSessionAccounts) => Effect.Effect<A, E, R>,
  ) {
    const identity = yield* authenticate(token).pipe(persisted("accountSession"));
    return yield* withLockedAccounts(identity, options, use);
  });

  const lockUser = Effect.fn("wsConnect.auth.lockUser")(function* (id: string) {
    const [account] = yield* db
      .select()
      .from(wsConnectUsers)
      .where(eq(wsConnectUsers.userId, id))
      .for("update");
    return account;
  });

  // Credential and session writes share the account lock. Re-read the session after waiting for it.
  const withLockedSession = Effect.fn("wsConnect.auth.withLockedSession")(function* <A, E, R>(
    identity: { readonly account: WsConnectAccount; readonly digest: string },
    use: (account: typeof wsConnectUsers.$inferSelect) => Effect.Effect<A, E, R>,
  ) {
    return yield* db.$client.withTransaction(
      Effect.gen(function* () {
        const account = yield* lockUser(identity.account.userId);
        if (!account?.enabled) return yield* new LocalAuthError({ code: "invalid_session" });
        yield* lookupSession(identity.digest);
        return yield* use(account);
      }),
    );
  });

  const requireAdmin = Effect.fn("wsConnect.auth.requireAdmin")(function* (token: Secret) {
    const identity = yield* authenticate(token);
    yield* requireInstallationAdmin(identity.account);
    return identity;
  });

  const revokeSessions = Effect.fn("wsConnect.auth.revokeSessions")(function* (id: string) {
    const [result] = yield* db.$client<{ readonly count: number }>`
      WITH revoked AS (DELETE FROM ws_connect_sessions WHERE user_id = ${id} RETURNING 1)
      SELECT count(*)::integer AS count FROM revoked
    `;
    return result?.count ?? 0;
  });

  const joinLegacyTeam = Effect.fn("wsConnect.auth.joinLegacyTeam")(function* (
    account: Pick<WsConnectAccount, "userId" | "role">,
    actor: AuditEvent["actor"],
  ) {
    const [team] = yield* db
      .select({ id: wsConnectTeams.id })
      .from(wsConnectTeams)
      .where(activeLegacyTeam)
      .for("share");
    if (!team) return false;
    const [joined] = yield* db
      .insert(wsConnectTeamMembers)
      .values({ teamId: team.id, userId: account.userId, role: account.role })
      .onConflictDoNothing()
      .returning({ teamId: wsConnectTeamMembers.teamId });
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

  const issueSession = Effect.fn("wsConnect.auth.issueSession")(function* (
    account: WsConnectAccount,
  ) {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const [record] = yield* db
      .insert(wsConnectSessions)
      .values({
        userId: account.userId,
        tokenDigest: digestToken(token),
        expiresAt: sql`${timeOfStatement} + interval '30 days'`,
      })
      .returning({ expiresAt: wsConnectSessions.expiresAt });
    if (!record) return yield* Effect.die("PostgreSQL did not return the new WS Connect session");
    return {
      account: accountView(account),
      accessToken: Redacted.make(token),
      expiresAt: record.expiresAt.toISOString(),
    };
  });

  const bootstrapAdmin = Effect.fn("wsConnect.auth.bootstrapAdmin")(function* (
    input: PasswordLogin,
  ) {
    if (!isUsername(input.username) || !isNewPassword(Redacted.value(input.password))) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const passwordHash = yield* withPasswordAttempt("bootstrap", hashPassword(input.password));
    return yield* db.$client.withTransaction(
      Effect.gen(function* () {
        yield* lockInstallation(db);
        const [existing] = yield* db
          .select({ userId })
          .from(wsConnectUsers)
          .where(eq(role, "admin"))
          .limit(1);
        if (existing) return yield* new LocalAuthError({ code: "bootstrap_already_completed" });
        const [account] = yield* db
          .insert(wsConnectUsers)
          .values({
            userId: NodeCrypto.randomUUID(),
            username: input.username,
            role: "admin",
            passwordHash,
          })
          .onConflictDoNothing({ target: username })
          .returning(accountColumns);
        if (!account) return yield* new LocalAuthError({ code: "username_taken" });
        if (!(yield* joinLegacyTeam(account, null))) {
          return yield* new LocalAuthSystemError({
            operation: "bootstrapAdmin",
            cause: "missing active legacy team",
          });
        }
        yield* appendAuditEvent(db, {
          actor: null,
          action: "account.bootstrap",
          targetType: "account",
          targetId: account.userId,
          details: {
            before: null,
            after: { username: account.username, role: account.role, enabled: true },
          },
        });
        return account;
      }),
    );
  }, persisted("bootstrapAdmin"));

  const resetAdminPassword = Effect.fn("wsConnect.auth.resetAdminPassword")(function* (
    input: PasswordLogin,
  ) {
    if (!isUsername(input.username) || !isNewPassword(Redacted.value(input.password))) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const passwordHash = yield* withPasswordAttempt("recovery", hashPassword(input.password));
    yield* db.$client.withTransaction(
      Effect.gen(function* () {
        yield* lockInstallation(db);
        const [account] = yield* db
          .select({ userId, role })
          .from(wsConnectUsers)
          .where(eq(username, input.username))
          .for("update");
        if (!account || account.role !== "admin") {
          return yield* new LocalAuthError({ code: "user_not_found" });
        }
        yield* db.update(wsConnectUsers).set({ passwordHash }).where(eq(userId, account.userId));
        const sessionsRevoked = yield* revokeSessions(account.userId);
        yield* appendAuditEvent(db, {
          actor: null,
          action: "account.recover",
          targetType: "account",
          targetId: account.userId,
          details: { sessionsRevoked },
        });
      }),
    );
  }, persisted("resetAdminPassword"));

  const login = Effect.fn("wsConnect.auth.login")(
    function* (input: PasswordLogin) {
      if (!isUsername(input.username) || !isPassword(Redacted.value(input.password))) {
        return yield* new LocalAuthError({ code: "invalid_input" });
      }
      const [candidate] = yield* db
        .select()
        .from(wsConnectUsers)
        .where(eq(wsConnectUsers.username, input.username));
      const matched = yield* verifyPassword(
        input.password,
        candidate?.enabled ? candidate.passwordHash : dummyHash,
      );
      if (!candidate?.enabled || !matched) {
        return yield* new LocalAuthError({ code: "invalid_credentials" });
      }
      return yield* db.$client.withTransaction(
        Effect.gen(function* () {
          const current = yield* lockUser(candidate.userId);
          if (!current?.enabled || current.passwordHash !== candidate.passwordHash) {
            return yield* new LocalAuthError({ code: "invalid_credentials" });
          }
          return yield* issueSession(current);
        }),
      );
    },
    loginWork.withPermitsIfAvailable(1),
    Effect.flatMap((result) =>
      Effect.fromOption(result).pipe(
        Effect.mapError(() => new LocalAuthError({ code: "rate_limited", retryAfterSeconds: 1 })),
      ),
    ),
    persisted("login"),
  );

  const session = Effect.fn("wsConnect.auth.session")(function* (token: Secret) {
    const { account, expiresAt } = yield* authenticate(token);
    return { account, expiresAt };
  }, persisted("session"));

  const logout = Effect.fn("wsConnect.auth.logout")(function* (token: Secret) {
    const identity = yield* authenticate(token);
    yield* withLockedSession(identity, () =>
      db.delete(wsConnectSessions).where(eq(wsConnectSessions.tokenDigest, identity.digest)),
    );
  }, persisted("logout"));

  const changePassword = Effect.fn("wsConnect.auth.changePassword")(function* (
    token: Secret,
    input: PasswordChange,
  ) {
    const identity = yield* authenticate(token);
    if (
      !isPassword(Redacted.value(input.currentPassword)) ||
      !isNewPassword(Redacted.value(input.newPassword))
    ) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const id = identity.account.userId;
    const [candidate] = yield* db
      .select({ passwordHash: wsConnectUsers.passwordHash })
      .from(wsConnectUsers)
      .where(eq(wsConnectUsers.userId, id));
    if (!candidate) return yield* new LocalAuthError({ code: "invalid_session" });
    const passwordHash = yield* withPasswordAttempt(
      `change:${id}`,
      Effect.gen(function* () {
        if (!(yield* verifyPassword(input.currentPassword, candidate.passwordHash))) {
          return yield* new LocalAuthError({ code: "invalid_credentials" });
        }
        return yield* hashPassword(input.newPassword);
      }),
    );
    return yield* withLockedSession(
      identity,
      Effect.fn("wsConnect.auth.rotatePassword")(function* (account) {
        if (account.passwordHash !== candidate.passwordHash) {
          return yield* new LocalAuthError({ code: "invalid_session" });
        }
        yield* db.update(wsConnectUsers).set({ passwordHash }).where(eq(wsConnectUsers.userId, id));
        const sessionsRevoked = yield* revokeSessions(id);
        yield* appendAuditEvent(db, {
          actor: account,
          action: "account.password_change",
          targetType: "account",
          targetId: id,
          details: { sessionsRevoked },
        });
        return yield* issueSession(account);
      }),
    );
  }, persisted("changePassword"));

  const listUsers = Effect.fn("wsConnect.auth.listUsers")(function* (token: Secret) {
    return yield* withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        return yield* db.select(userColumns).from(wsConnectUsers).orderBy(asc(username));
      }),
    );
  }, persisted("listUsers"));

  const createUser = Effect.fn("wsConnect.auth.createUser")(function* (
    token: Secret,
    input: PasswordLogin,
  ) {
    const admin = yield* requireAdmin(token);
    if (!isUsername(input.username) || !isNewPassword(Redacted.value(input.password))) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const passwordHash = yield* withPasswordAttempt(
      `admin:${admin.account.userId}`,
      hashPassword(input.password),
    );
    return yield* withLockedAccounts(admin, { lock: "update" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        const [user] = yield* db
          .insert(wsConnectUsers)
          .values({
            userId: NodeCrypto.randomUUID(),
            username: input.username,
            role: "member",
            passwordHash,
          })
          .onConflictDoNothing({ target: wsConnectUsers.username })
          .returning(userColumns);
        if (!user) return yield* new LocalAuthError({ code: "username_taken" });
        yield* appendAuditEvent(db, {
          actor,
          action: "account.create",
          targetType: "account",
          targetId: user.userId,
          details: {
            before: null,
            after: { username: user.username, role: user.role, enabled: user.enabled },
          },
        });
        yield* joinLegacyTeam(user, actor);
        return user;
      }),
    );
  }, persisted("createUser"));

  const resetPassword = Effect.fn("wsConnect.auth.resetPassword")(function* (
    token: Secret,
    id: string,
    newPassword: Secret,
  ) {
    const admin = yield* requireAdmin(token);
    if (!isUserId(id) || !isNewPassword(Redacted.value(newPassword))) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const passwordHash = yield* withPasswordAttempt(
      `admin:${admin.account.userId}`,
      hashPassword(newPassword),
    );
    yield* withLockedAccounts(admin, { lock: "update", subjectId: id }, ({ actor, subject }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        if (!subject) return yield* new LocalAuthError({ code: "user_not_found" });
        if (subject.role === "admin")
          return yield* new LocalAuthError({ code: "admin_account_required" });
        yield* db.update(wsConnectUsers).set({ passwordHash }).where(eq(wsConnectUsers.userId, id));
        const sessionsRevoked = yield* revokeSessions(subject.userId);
        yield* appendAuditEvent(db, {
          actor,
          action: "account.password_reset",
          targetType: "account",
          targetId: subject.userId,
          details: { sessionsRevoked },
        });
      }),
    );
  }, persisted("resetPassword"));

  const setUserStatus = Effect.fn("wsConnect.auth.setUserStatus")(function* (
    token: Secret,
    id: string,
    enable: boolean,
  ) {
    return yield* withAccountSession(
      token,
      { lock: "update", subjectId: id },
      ({ actor, subject: account }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          if (!account) return yield* new LocalAuthError({ code: "user_not_found" });
          if (!enable) yield* requireAccountCanLoseAdminAccess(db, account);
          const consumeLegacyJoin = enable && account.legacyTeamJoinOnEnable;
          if (consumeLegacyJoin) yield* joinLegacyTeam(account, actor);
          yield* db
            .update(wsConnectUsers)
            .set({
              enabled: enable,
              ...(consumeLegacyJoin ? { legacyTeamJoinOnEnable: false } : {}),
            })
            .where(eq(wsConnectUsers.userId, id));
          const sessionsRevoked = enable ? 0 : yield* revokeSessions(account.userId);
          if (account.enabled !== enable || sessionsRevoked > 0) {
            yield* appendAuditEvent(db, {
              actor,
              action: "account.status",
              targetType: "account",
              targetId: account.userId,
              details: {
                before: { enabled: account.enabled },
                after: { enabled: enable },
                ...(enable ? {} : { sessionsRevoked }),
              },
            });
          }
          return userView({ ...account, enabled: enable });
        }),
    );
  }, persisted("setUserStatus"));

  const setUserRole = Effect.fn("wsConnect.auth.setUserRole")(function* (
    token: Secret,
    id: string,
    nextRole: WsConnectRole,
  ) {
    if (!isRole(nextRole)) return yield* new LocalAuthError({ code: "invalid_input" });
    return yield* withAccountSession(
      token,
      { lock: "update", subjectId: id },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          if (!subject) return yield* new LocalAuthError({ code: "user_not_found" });
          if (subject.role === nextRole) return userView(subject);
          if (nextRole === "admin" && !subject.enabled) {
            return yield* new LocalAuthError({ code: "user_disabled" });
          }
          if (subject.enabled && subject.role === "admin") {
            yield* requireOtherInstallationAdmin(db, subject.userId);
          }
          yield* db
            .update(wsConnectUsers)
            .set({ role: nextRole })
            .where(eq(userId, subject.userId));
          yield* appendAuditEvent(db, {
            actor,
            action: "account.role",
            targetType: "account",
            targetId: subject.userId,
            details: { before: { role: subject.role }, after: { role: nextRole } },
          });
          return userView({ ...subject, role: nextRole });
        }),
    );
  }, persisted("setUserRole"));

  const pruneExpiredSessions = db.$client`
    DELETE FROM ws_connect_sessions
    WHERE token_digest IN (
      SELECT token_digest FROM ws_connect_sessions
      WHERE expires_at <= statement_timestamp()
      ORDER BY expires_at
      LIMIT 4096
      FOR UPDATE SKIP LOCKED
    )
  `.pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) => new LocalAuthSystemError({ operation: "pruneExpiredSessions", cause }),
    ),
  );

  return LocalAuth.of({
    bootstrapAdmin,
    resetAdminPassword,
    login,
    session,
    withAccountSession,
    logout,
    changePassword,
    listUsers,
    createUser,
    resetPassword,
    setUserStatus,
    setUserRole,
    pruneExpiredSessions,
  });
});

export const layer = Layer.effect(LocalAuth, make);
