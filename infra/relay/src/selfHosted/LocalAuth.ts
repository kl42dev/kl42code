// @effect-diagnostics-next-line nodeBuiltinImport:off -- Node provides scrypt and constant-time digest comparison.
import * as NodeCrypto from "node:crypto";

import {
  WsConnectAccessToken,
  type WsConnectAccount,
  type WsConnectAccountIdentity,
  type WsConnectActiveSession,
  type WsConnectAdminUser,
  type WsConnectAuthResponse,
  type WsConnectClosedAccount,
  WsConnectDeviceLabel,
  type WsConnectInvitation,
  WsConnectInvitationId,
  type WsConnectIssueInvitationRequest,
  type WsConnectIssueInvitationResponse,
  type WsConnectListInvitationsResponse,
  WsConnectNewPassword,
  WsConnectPassword,
  type WsConnectRedeemInvitationResponse,
  WsConnectRole,
  type WsConnectSessionResponse,
  WsConnectSetDisplayNameRequest,
  WsConnectUpdateUserRequest,
  WsConnectUserId,
  WsConnectUsername,
} from "@t3tools/contracts/wsConnectAuth";
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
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
import {
  wsConnectInvitations as invitations,
  wsConnectSessions,
  wsConnectUsers,
} from "../persistence/wsConnectAuthSchema.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";
import { wsTeamHostGrants } from "../persistence/wsTeamHostSchema.ts";
import { revokeTeamHostGrants } from "../team-hosts/revokeTeamHostGrants.ts";
import {
  type LockedAccount,
  lockAccounts,
  lockInstallation,
  requireAccountCanLoseAdminAccess,
  requireInstallationAdmin,
  requireOtherInstallationAdmin,
} from "./AdminGuard.ts";
import { type Failure, LocalAuthError, LocalAuthSystemError, persisted } from "./AuthErrors.ts";
import {
  type AuditEvent,
  type AuditPrunerOptions,
  appendAuditEvent,
  makeAuditPruner,
} from "./AuditRecord.ts";
import { activeLegacyTeam } from "./LegacyTeam.ts";
import * as VaultAuthority from "./VaultAuthority.ts";

export { type Failure, LocalAuthError } from "./AuthErrors.ts";

export const revokeRestoredCredentials = Effect.fn("wsConnect.auth.revokeRestoredCredentials")(
  function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.$client`
      SELECT count(*) FROM (SELECT user_id FROM ws_connect_users ORDER BY user_id FOR UPDATE) AS locked
    `;
    yield* VaultAuthority.resetRestoredAccounts();
    yield* db.delete(wsConnectSessions);
    yield* db.delete(invitations);
  },
);

type Secret = Redacted.Redacted<string>;
type PasswordLogin = { readonly username: string; readonly password: Secret };
type DeviceLogin = PasswordLogin & { readonly deviceLabel?: string };
type PasswordChange = { readonly currentPassword: Secret; readonly newPassword: Secret };
type SessionGrant = Omit<WsConnectAuthResponse, "accessToken"> & { readonly accessToken: Secret };
type InvitationGrant = Omit<WsConnectIssueInvitationResponse, "code"> & { readonly code: Secret };
type TicketGrant = Omit<WsConnectRedeemInvitationResponse, "ticket"> & { readonly ticket: Secret };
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
    readonly login: (input: DeviceLogin) => Effect.Effect<SessionGrant, Failure>;
    readonly session: (token: Secret) => Effect.Effect<WsConnectSessionResponse, Failure>;
    readonly setDisplayName: (
      token: Secret,
      input: WsConnectSetDisplayNameRequest,
      subjectId?: string,
    ) => Effect.Effect<WsConnectAccountIdentity, Failure>;
    readonly listSessions: (
      token: Secret,
    ) => Effect.Effect<ReadonlyArray<WsConnectActiveSession>, Failure>;
    readonly withAccountSession: <A, E, R>(
      token: Secret,
      options: AccountLock,
      use: (accounts: LockedSessionAccounts) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | Failure, R>;
    readonly logout: (token: Secret) => Effect.Effect<void, Failure>;
    readonly logoutAll: (token: Secret) => Effect.Effect<void, Failure>;
    readonly changePassword: (
      token: Secret,
      input: PasswordChange,
    ) => Effect.Effect<SessionGrant, Failure>;
    readonly listUsers: (
      token: Secret,
    ) => Effect.Effect<ReadonlyArray<WsConnectAdminUser>, Failure>;
    readonly issueInvitation: (
      token: Secret,
      input: WsConnectIssueInvitationRequest,
    ) => Effect.Effect<InvitationGrant, Failure>;
    readonly listInvitations: (
      token: Secret,
    ) => Effect.Effect<WsConnectListInvitationsResponse, Failure>;
    readonly revokeInvitation: (
      token: Secret,
      invitationId: string,
    ) => Effect.Effect<void, Failure>;
    readonly redeemInvitation: (code: Secret) => Effect.Effect<TicketGrant, Failure>;
    readonly authorizeActivation: (ticket: Secret) => Effect.Effect<void, Failure>;
    readonly completeActivation: (
      ticket: Secret,
      password: Secret,
      deviceLabel?: string,
    ) => Effect.Effect<SessionGrant, Failure>;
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
    readonly updateUser: (
      token: Secret,
      userId: string,
      input: WsConnectUpdateUserRequest,
    ) => Effect.Effect<WsConnectAdminUser, Failure>;
    readonly closeUser: (
      token: Secret,
      userId: string,
    ) => Effect.Effect<WsConnectClosedAccount, Failure>;
    readonly pruneExpiredSessions: Effect.Effect<void, LocalAuthSystemError>;
    readonly startAuditCleanup: Effect.Effect<boolean>;
    readonly awaitAuditCleanup: Effect.Effect<void>;
  }
>()("t3code-relay/selfHosted/LocalAuth") {}

const isUsername = Schema.is(WsConnectUsername);
const isPassword = Schema.is(WsConnectPassword);
const isNewPassword = Schema.is(WsConnectNewPassword);
const isAccessToken = Schema.is(WsConnectAccessToken);
const isDeviceLabel = Schema.is(WsConnectDeviceLabel);
const isUserId = Schema.is(WsConnectUserId);
const isInvitationId = Schema.is(WsConnectInvitationId);
const isUserUpdate = Schema.is(WsConnectUpdateUserRequest);
const decodeDisplayNameUpdate = Schema.decodeUnknownOption(WsConnectSetDisplayNameRequest);

const { userId, username, displayName, role, enabled } = wsConnectUsers;
const identityColumns = { userId, username, displayName };
const accountColumns = { ...identityColumns, role };
const userColumns = { ...accountColumns, enabled };
const invitationColumns = {
  invitationId: invitations.invitationId,
  userId: invitations.userId,
  purpose: invitations.purpose,
  expiresAt: invitations.expiresAt,
  redeemedAt: invitations.redeemedAt,
  ticketExpiresAt: invitations.ticketExpiresAt,
};
const timeOfStatement = sql`statement_timestamp()`;

type AccountIdentityRow = Pick<LockedAccount, keyof typeof identityColumns>;
export const accountIdentityView = ({
  userId,
  username,
  displayName,
}: AccountIdentityRow): WsConnectAccountIdentity => ({
  userId,
  username,
  ...(displayName === null ? {} : { displayName }),
});
const accountView = (
  account: AccountIdentityRow & Pick<LockedAccount, "role">,
): WsConnectAccount => ({
  ...accountIdentityView(account),
  role: account.role,
});
const userView = (
  account: Parameters<typeof accountView>[0] & Pick<LockedAccount, "enabled">,
): WsConnectAdminUser => ({
  ...accountView(account),
  enabled: account.enabled,
});

const digestToken = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");
const randomCredential = () => NodeCrypto.randomBytes(32).toString("base64url");
type InvitationCredential = "code" | "ticket";
const digestInvitationCredential = (kind: InvitationCredential, value: string) =>
  digestToken(`ws-connect/activation/${kind}:${value}`);
const invalidInvitationCredential = (kind: InvitationCredential) =>
  new LocalAuthError({
    code: kind === "code" ? "invalid_invitation" : "invalid_activation_ticket",
  });

const invitationView = (
  {
    expiresAt,
    redeemedAt,
    ticketExpiresAt,
    ...values
  }: Pick<typeof invitations.$inferSelect, keyof typeof invitationColumns>,
  account: AccountIdentityRow,
): WsConnectInvitation => ({
  ...values,
  ...accountIdentityView(account),
  expiresAt: expiresAt.toISOString(),
  redeemedAt: redeemedAt?.toISOString() ?? null,
  ticketExpiresAt: ticketExpiresAt?.toISOString() ?? null,
});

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

const make = Effect.fn("wsConnect.auth.make")(function* (options?: AuditPrunerOptions) {
  const db = yield* RelayDb.RelayDb;
  const auditPruner = yield* makeAuditPruner(db, options);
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
      .select({
        ...accountColumns,
        expiresAt: wsConnectSessions.expiresAt,
        sessionId: wsConnectSessions.sessionId,
        deviceLabel: wsConnectSessions.deviceLabel,
      })
      .from(wsConnectSessions)
      .innerJoin(wsConnectUsers, eq(wsConnectSessions.userId, wsConnectUsers.userId))
      .where(
        and(
          eq(wsConnectSessions.tokenDigest, digest),
          eq(wsConnectUsers.enabled, true),
          eq(wsConnectUsers.state, "active"),
          gt(wsConnectSessions.expiresAt, timeOfStatement),
        ),
      );
    if (!record) return yield* new LocalAuthError({ code: "invalid_session" });
    return {
      account: accountView(record),
      expiresAt: record.expiresAt.toISOString(),
      sessionId: record.sessionId,
      deviceLabel: record.deviceLabel,
    };
  });

  const authenticate = Effect.fn("wsConnect.auth.authenticate")(function* (token: Secret) {
    const value = Redacted.value(token);
    if (!isAccessToken(value)) return yield* new LocalAuthError({ code: "invalid_session" });
    const digest = digestToken(value);
    const result = yield* sessionLookups.withPermitsIfAvailable(1)(lookupSession(digest));
    if (Option.isNone(result)) return yield* new LocalAuthError({ code: "rate_limited" });
    return { ...result.value, digest };
  });

  const requireSessionForAccount = Effect.fn("wsConnect.auth.requireSessionForAccount")(function* <
    Account extends Pick<LockedAccount, "userId" | "enabled" | "state">,
  >(account: Account | undefined, digest: string) {
    if (!account?.enabled || account.state !== "active") {
      return yield* new LocalAuthError({ code: "invalid_session" });
    }
    const session = yield* lookupSession(digest);
    if (session.account.userId !== account.userId) {
      return yield* new LocalAuthError({ code: "invalid_session" });
    }
    return account;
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
          const actor = yield* requireSessionForAccount(
            accounts.find((account) => account.userId === actorId),
            identity.digest,
          ).pipe(persisted("accountSession"));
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
        const account = yield* requireSessionForAccount(
          yield* lockUser(identity.account.userId),
          identity.digest,
        );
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

  const discardInvitations = Effect.fn("wsConnect.auth.discardInvitations")(function* (id: string) {
    const rows = yield* db
      .delete(invitations)
      .where(eq(invitations.userId, id))
      .returning({ invitationId: invitations.invitationId });
    return rows.length;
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
    account: Parameters<typeof accountView>[0],
    deviceLabel?: string,
  ) {
    const token = randomCredential();
    const [record] = yield* db
      .insert(wsConnectSessions)
      .values({
        userId: account.userId,
        tokenDigest: digestToken(token),
        deviceLabel: deviceLabel ?? null,
        createdAt: timeOfStatement,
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
        return accountView(account);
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
          .select({ userId, role, state: wsConnectUsers.state, enabled })
          .from(wsConnectUsers)
          .where(eq(username, input.username))
          .for("update");
        if (!account) return yield* new LocalAuthError({ code: "user_not_found" });
        if (account.state !== "active" || !account.enabled || account.role !== "admin") {
          return yield* new LocalAuthError({ code: "admin_required" });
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

  const pruneAuditAfterSignIn = auditPruner.start("activity").pipe(Effect.asVoid);

  const login = Effect.fn("wsConnect.auth.login")(
    function* (input: DeviceLogin) {
      if (
        !isUsername(input.username) ||
        !isPassword(Redacted.value(input.password)) ||
        (input.deviceLabel !== undefined && !isDeviceLabel(input.deviceLabel))
      ) {
        return yield* new LocalAuthError({ code: "invalid_input" });
      }
      const [candidate] = yield* db
        .select()
        .from(wsConnectUsers)
        .where(eq(wsConnectUsers.username, input.username));
      const matched = yield* verifyPassword(
        input.password,
        (candidate?.enabled && candidate.state === "active" && candidate.passwordHash) || dummyHash,
      );
      if (!candidate?.enabled || candidate.state !== "active" || !matched) {
        return yield* new LocalAuthError({ code: "invalid_credentials" });
      }
      return yield* db.$client.withTransaction(
        Effect.gen(function* () {
          const current = yield* lockUser(candidate.userId);
          if (
            !current?.enabled ||
            current.state !== "active" ||
            current.username !== candidate.username ||
            current.passwordHash !== candidate.passwordHash
          ) {
            return yield* new LocalAuthError({ code: "invalid_credentials" });
          }
          return yield* issueSession(current, input.deviceLabel);
        }),
      );
    },
    loginWork.withPermitsIfAvailable(1),
    Effect.flatMap((result) =>
      Effect.fromOption(result).pipe(
        Effect.mapError(() => new LocalAuthError({ code: "rate_limited", retryAfterSeconds: 1 })),
      ),
    ),
    Effect.tap(() => pruneAuditAfterSignIn),
    persisted("login"),
  );

  const session = Effect.fn("wsConnect.auth.session")(function* (token: Secret) {
    const { account, expiresAt } = yield* authenticate(token);
    return { account, expiresAt };
  }, persisted("session"));

  const listSessions = Effect.fn("wsConnect.auth.listSessions")(function* (token: Secret) {
    const identity = yield* authenticate(token);
    const columns = wsConnectSessions;
    return yield* withLockedAccounts(identity, { lock: "share" }, ({ actor }) =>
      db
        .select({
          sessionId: columns.sessionId,
          createdAt: columns.createdAt,
          deviceLabel: columns.deviceLabel,
          expiresAt: columns.expiresAt,
        })
        .from(wsConnectSessions)
        .where(and(eq(columns.userId, actor.userId), gt(columns.expiresAt, timeOfStatement)))
        .orderBy(sql`${columns.createdAt} DESC NULLS LAST`, asc(columns.sessionId))
        .pipe(
          Effect.map((rows) =>
            rows.map(({ sessionId, createdAt, deviceLabel, expiresAt }) => ({
              sessionId,
              current: sessionId === identity.sessionId,
              expiresAt: expiresAt.toISOString(),
              ...(createdAt && { createdAt: createdAt.toISOString() }),
              ...(deviceLabel && { deviceLabel }),
            })),
          ),
        ),
    );
  }, persisted("listSessions"));

  const logout = Effect.fn("wsConnect.auth.logout")(function* (token: Secret) {
    const identity = yield* authenticate(token);
    yield* withLockedSession(identity, () =>
      db.delete(wsConnectSessions).where(eq(wsConnectSessions.tokenDigest, identity.digest)),
    );
  }, persisted("logout"));

  const logoutAll = Effect.fn("wsConnect.auth.logoutAll")(function* (token: Secret) {
    const identity = yield* authenticate(token);
    yield* withLockedSession(identity, (account) =>
      Effect.gen(function* () {
        const sessionsRevoked = yield* revokeSessions(account.userId);
        yield* appendAuditEvent(db, {
          actor: account,
          action: "account.logout_all",
          targetType: "account",
          targetId: account.userId,
          details: { sessionsRevoked },
        });
      }),
    );
  }, persisted("logoutAll"));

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
    if (!candidate?.passwordHash) return yield* new LocalAuthError({ code: "invalid_session" });
    const previousHash = candidate.passwordHash;
    const passwordHash = yield* withPasswordAttempt(
      `change:${id}`,
      Effect.gen(function* () {
        if (!(yield* verifyPassword(input.currentPassword, previousHash))) {
          return yield* new LocalAuthError({ code: "invalid_credentials" });
        }
        return yield* hashPassword(input.newPassword);
      }),
    );
    return yield* withLockedSession(
      identity,
      Effect.fn("wsConnect.auth.rotatePassword")(function* (account) {
        if (account.passwordHash !== previousHash) {
          return yield* new LocalAuthError({ code: "invalid_session" });
        }
        yield* db.update(wsConnectUsers).set({ passwordHash }).where(eq(wsConnectUsers.userId, id));
        const sessionsRevoked = yield* revokeSessions(id);
        const invitationsRevoked = yield* discardInvitations(id);
        yield* appendAuditEvent(db, {
          actor: account,
          action: "account.password_change",
          targetType: "account",
          targetId: id,
          details: { sessionsRevoked, ...(invitationsRevoked > 0 && { invitationsRevoked }) },
        });
        return yield* issueSession(account, identity.deviceLabel ?? undefined);
      }),
    );
  }, persisted("changePassword"));

  const listUsers = Effect.fn("wsConnect.auth.listUsers")(function* (token: Secret) {
    return yield* withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        const rows = yield* db
          .select(userColumns)
          .from(wsConnectUsers)
          .where(eq(wsConnectUsers.state, "active"))
          .orderBy(asc(username));
        return rows.map(userView);
      }),
    );
  }, persisted("listUsers"));

  const listInvitations = Effect.fn("wsConnect.auth.listInvitations")(function* (token: Secret) {
    return yield* withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        const rows = yield* db
          .select({
            ...identityColumns,
            state: wsConnectUsers.state,
            invitation: invitationColumns,
          })
          .from(wsConnectUsers)
          .leftJoin(invitations, eq(userId, invitations.userId))
          .where(or(eq(wsConnectUsers.state, "pending"), isNotNull(invitations.invitationId)))
          .orderBy(asc(username));
        return {
          pendingUsers: rows.flatMap((row) =>
            row.state === "pending" ? [accountIdentityView(row)] : [],
          ),
          invitations: rows.flatMap((row) =>
            row.invitation ? [invitationView(row.invitation, row)] : [],
          ),
        };
      }),
    );
  }, persisted("listInvitations"));

  const issueInvitation = Effect.fn("wsConnect.auth.issueInvitation")(function* (
    token: Secret,
    input: WsConnectIssueInvitationRequest,
  ) {
    return yield* withAccountSession(
      token,
      { lock: "update", ...("userId" in input && { subjectId: input.userId }) },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          let account: Pick<LockedAccount, keyof typeof userColumns | "state"> | undefined =
            subject;
          if ("username" in input) {
            if (!isUsername(input.username)) {
              return yield* new LocalAuthError({ code: "invalid_input" });
            }
            [account] = yield* db
              .insert(wsConnectUsers)
              .values({
                userId: NodeCrypto.randomUUID(),
                username: input.username,
                role: "member",
                enabled: false,
                state: "pending",
              })
              .onConflictDoNothing({ target: username })
              .returning({ ...userColumns, state: wsConnectUsers.state });
            if (!account) return yield* new LocalAuthError({ code: "username_taken" });
            yield* appendAuditEvent(db, {
              actor,
              action: "account.create",
              targetType: "account",
              targetId: account.userId,
              details: {
                before: null,
                after: { username: account.username, accountState: "pending" },
              },
            });
          }
          if (!account || account.state === "closed") {
            return yield* new LocalAuthError({ code: "user_not_found" });
          }
          if (account.state !== (input.purpose === "activate" ? "pending" : "active")) {
            return yield* new LocalAuthError({ code: "invitation_not_applicable" });
          }
          if (input.purpose === "reset") {
            if (account.role === "admin") {
              return yield* new LocalAuthError({ code: "admin_account_required" });
            }
            if (!account.enabled) return yield* new LocalAuthError({ code: "user_disabled" });
          }
          const invitationsRevoked = yield* discardInvitations(account.userId);
          const code = randomCredential();
          const [row] = yield* db
            .insert(invitations)
            .values({
              userId: account.userId,
              issuedBy: actor.userId,
              purpose: input.purpose,
              codeDigest: digestInvitationCredential("code", code),
              expiresAt: sql`${timeOfStatement} + interval '48 hours'`,
            })
            .returning(invitationColumns);
          if (!row)
            return yield* Effect.die("PostgreSQL did not return the new WS Connect invitation");
          yield* appendAuditEvent(db, {
            actor,
            action: "invitation.issue",
            targetType: "invitation",
            targetId: row.invitationId,
            details: {
              accountId: row.userId,
              invitationPurpose: row.purpose,
              invitationsRevoked,
            },
          });
          return { invitation: invitationView(row, account), code: Redacted.make(code) };
        }),
    );
  }, persisted("issueInvitation"));

  const revokeInvitation = Effect.fn("wsConnect.auth.revokeInvitation")(function* (
    token: Secret,
    invitationId: string,
  ) {
    const admin = yield* requireAdmin(token);
    if (!isInvitationId(invitationId)) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const key = eq(invitations.invitationId, invitationId);
    const [candidate] = yield* db
      .select({ userId: invitations.userId })
      .from(invitations)
      .where(key);
    yield* withLockedAccounts(
      admin,
      { lock: "update", ...(candidate && { subjectId: candidate.userId }) },
      ({ actor }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          if (!candidate) return;
          const [removed] = yield* db
            .delete(invitations)
            .where(and(key, eq(invitations.userId, candidate.userId)))
            .returning({ userId: invitations.userId, purpose: invitations.purpose });
          if (removed) {
            yield* appendAuditEvent(db, {
              actor,
              action: "invitation.revoke",
              targetType: "invitation",
              targetId: invitationId.toLowerCase(),
              details: { accountId: removed.userId, invitationPurpose: removed.purpose },
            });
          }
        }),
    );
  }, persisted("revokeInvitation"));

  const lookupInvitation = Effect.fn("wsConnect.auth.lookupInvitation")(function* (
    kind: InvitationCredential,
    digest: string,
    invitationId?: string,
  ) {
    const digestColumn = kind === "code" ? invitations.codeDigest : invitations.ticketDigest;
    const usable =
      kind === "code"
        ? and(isNull(invitations.redeemedAt), gt(invitations.expiresAt, timeOfStatement))
        : gt(invitations.ticketExpiresAt, timeOfStatement);
    const [row] = yield* db
      .select({
        invitationId: invitations.invitationId,
        userId: invitations.userId,
        purpose: invitations.purpose,
        digest: digestColumn,
      })
      .from(invitations)
      .innerJoin(wsConnectUsers, eq(userId, invitations.userId))
      .where(
        and(
          invitationId === undefined
            ? eq(digestColumn, digest)
            : eq(invitations.invitationId, invitationId),
          usable,
          or(
            and(eq(invitations.purpose, "activate"), eq(wsConnectUsers.state, "pending")),
            and(
              eq(invitations.purpose, "reset"),
              eq(wsConnectUsers.state, "active"),
              eq(enabled, true),
              eq(role, "member"),
            ),
          ),
        ),
      );
    const expected = row?.digest ? Buffer.from(row.digest, "hex") : Buffer.alloc(32);
    const supplied = Buffer.from(digest, "hex");
    if (
      expected.length !== supplied.length ||
      !NodeCrypto.timingSafeEqual(expected, supplied) ||
      !row
    ) {
      return yield* invalidInvitationCredential(kind);
    }
    return row;
  });

  const readInvitationCredential = Effect.fn("wsConnect.auth.readInvitationCredential")(function* (
    kind: InvitationCredential,
    credential: Secret,
  ) {
    const value = Redacted.value(credential);
    if (!isAccessToken(value)) return yield* invalidInvitationCredential(kind);
    const digest = digestInvitationCredential(kind, value);
    const invitation = yield* lookupInvitation(kind, digest);
    return { invitationId: invitation.invitationId, userId: invitation.userId, digest };
  });

  const lockInvitationAccount = Effect.fn("wsConnect.auth.lockInvitationAccount")(function* (
    kind: InvitationCredential,
    candidate: {
      readonly userId: string;
      readonly invitationId: string;
      readonly digest: string;
    },
  ) {
    const account = yield* lockUser(candidate.userId);
    const row = yield* lookupInvitation(kind, candidate.digest, candidate.invitationId);
    if (!account || row.userId !== account.userId) return yield* invalidInvitationCredential(kind);
    return { account, purpose: row.purpose, invitationId: row.invitationId };
  });

  const redeemInvitation = Effect.fn("wsConnect.auth.redeemInvitation")(function* (code: Secret) {
    const candidate = yield* readInvitationCredential("code", code);
    return yield* db.$client.withTransaction(
      Effect.gen(function* () {
        const { account, purpose, invitationId } = yield* lockInvitationAccount("code", candidate);
        const ticket = randomCredential();
        const [row] = yield* db
          .update(invitations)
          .set({
            redeemedAt: timeOfStatement,
            ticketDigest: digestInvitationCredential("ticket", ticket),
            ticketExpiresAt: sql`${timeOfStatement} + interval '10 minutes'`,
          })
          .where(eq(invitations.invitationId, invitationId))
          .returning({ expiresAt: invitations.ticketExpiresAt });
        if (!row?.expiresAt)
          return yield* Effect.die("PostgreSQL did not return the password-change deadline");
        yield* appendAuditEvent(db, {
          actor: account,
          action: "invitation.redeem",
          targetType: "invitation",
          targetId: invitationId,
          details: { accountId: account.userId, invitationPurpose: purpose },
        });
        return { ticket: Redacted.make(ticket), purpose, expiresAt: row.expiresAt.toISOString() };
      }),
    );
  }, persisted("redeemInvitation"));

  const authorizeActivation = Effect.fn("wsConnect.auth.authorizeActivation")(
    (ticket: Secret) => readInvitationCredential("ticket", ticket),
    Effect.asVoid,
    persisted("authorizeActivation"),
  );

  const completeActivation = Effect.fn("wsConnect.auth.completeActivation")(function* (
    ticket: Secret,
    password: Secret,
    deviceLabel?: string,
  ) {
    const candidate = yield* readInvitationCredential("ticket", ticket);
    if (
      !isNewPassword(Redacted.value(password)) ||
      (deviceLabel !== undefined && !isDeviceLabel(deviceLabel))
    ) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const passwordHash = yield* withPasswordAttempt(
      `activation:${candidate.userId}`,
      hashPassword(password),
    );
    const grant = yield* db.$client.withTransaction(
      Effect.gen(function* () {
        const { account, purpose, invitationId } = yield* lockInvitationAccount(
          "ticket",
          candidate,
        );
        yield* db.delete(invitations).where(eq(invitations.invitationId, invitationId));
        yield* db
          .update(wsConnectUsers)
          .set({ state: "active", enabled: true, passwordHash })
          .where(eq(userId, account.userId));
        if (purpose === "activate") {
          yield* joinLegacyTeam(account, account);
          yield* appendAuditEvent(db, {
            actor: account,
            action: "account.activate",
            targetType: "account",
            targetId: account.userId,
            details: {
              before: { accountState: "pending" },
              after: { accountState: "active", enabled: true },
            },
          });
        } else {
          const sessionsRevoked = yield* revokeSessions(account.userId);
          yield* appendAuditEvent(db, {
            actor: account,
            action: "account.password_reset",
            targetType: "account",
            targetId: account.userId,
            details: { sessionsRevoked },
          });
        }
        return yield* issueSession(account, deviceLabel);
      }),
    );
    yield* pruneAuditAfterSignIn;
    return grant;
  }, persisted("completeActivation"));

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
          if (account?.state !== "active")
            return yield* new LocalAuthError({ code: "user_not_found" });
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
          const invitationsRevoked = enable ? 0 : yield* discardInvitations(account.userId);
          if (account.enabled !== enable || sessionsRevoked > 0 || invitationsRevoked > 0) {
            yield* appendAuditEvent(db, {
              actor,
              action: "account.status",
              targetType: "account",
              targetId: account.userId,
              details: {
                before: { enabled: account.enabled },
                after: { enabled: enable },
                ...(enable ? {} : { sessionsRevoked }),
                ...(invitationsRevoked > 0 && { invitationsRevoked }),
              },
            });
          }
          return userView({ ...account, enabled: enable });
        }),
    );
  }, persisted("setUserStatus"));

  const updateUser = Effect.fn("wsConnect.auth.updateUser")(function* (
    token: Secret,
    id: string,
    input: WsConnectUpdateUserRequest,
  ) {
    if (!isUserUpdate(input)) return yield* new LocalAuthError({ code: "invalid_input" });
    return yield* withAccountSession(
      token,
      { lock: "update", subjectId: id },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          if (
            !subject ||
            subject.state === "closed" ||
            (subject.state === "pending" && input.role !== undefined)
          ) {
            return yield* new LocalAuthError({ code: "user_not_found" });
          }
          const nextUsername = input.username ?? subject.username;
          const nextRole = input.role ?? subject.role;
          const renamed = nextUsername !== subject.username;
          const roleChanged = nextRole !== subject.role;
          if (!renamed && !roleChanged) return userView(subject);
          if (roleChanged) {
            if (nextRole === "admin" && !subject.enabled) {
              return yield* new LocalAuthError({ code: "user_disabled" });
            }
            if (subject.enabled && subject.role === "admin") {
              yield* requireOtherInstallationAdmin(db, subject.userId);
            }
          }
          if (renamed) {
            const [existing] = yield* db
              .select({ userId })
              .from(wsConnectUsers)
              .where(eq(username, nextUsername));
            if (existing) return yield* new LocalAuthError({ code: "username_taken" });
          }
          yield* db
            .update(wsConnectUsers)
            .set({ username: nextUsername, role: nextRole })
            .where(eq(userId, subject.userId));
          if (renamed) {
            yield* appendAuditEvent(db, {
              actor,
              action: "account.rename",
              targetType: "account",
              targetId: subject.userId,
              details: {
                before: { username: subject.username },
                after: { username: nextUsername },
              },
            });
          }
          if (roleChanged) {
            const invitationsRevoked =
              nextRole === "admin" ? yield* discardInvitations(subject.userId) : 0;
            yield* appendAuditEvent(db, {
              actor,
              action: "account.role",
              targetType: "account",
              targetId: subject.userId,
              details: {
                before: { role: subject.role },
                after: { role: nextRole },
                ...(invitationsRevoked > 0 && { invitationsRevoked }),
              },
            });
          }
          return userView({ ...subject, username: nextUsername, role: nextRole });
        }),
    );
  }, persisted("updateUser"));

  const setUserRole = Effect.fn("wsConnect.auth.setUserRole")(
    (token: Secret, id: string, role: WsConnectRole) => updateUser(token, id, { role }),
  );

  const setDisplayName = Effect.fn("wsConnect.auth.setDisplayName")(function* (
    token: Secret,
    input: WsConnectSetDisplayNameRequest,
    subjectId?: string,
  ) {
    const decoded = decodeDisplayNameUpdate(input);
    if (Option.isNone(decoded)) return yield* new LocalAuthError({ code: "invalid_input" });
    const displayName = decoded.value.displayName || null;
    return yield* withAccountSession(
      token,
      { lock: "update", ...(subjectId === undefined ? {} : { subjectId }) },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          if (subjectId !== undefined) yield* requireInstallationAdmin(actor);
          const account = subjectId === undefined ? actor : subject;
          if (!account) return yield* new LocalAuthError({ code: "user_not_found" });
          if (displayName !== account.displayName) {
            yield* db.update(wsConnectUsers).set({ displayName }).where(eq(userId, account.userId));
          }
          return accountIdentityView({ ...account, displayName });
        }),
    );
  }, persisted("setDisplayName"));

  const closeUser = Effect.fn("wsConnect.auth.closeUser")(function* (token: Secret, id: string) {
    return yield* withAccountSession(
      token,
      { lock: "update", subjectId: id },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          if (!subject) return yield* new LocalAuthError({ code: "user_not_found" });
          const identity = accountIdentityView(subject);
          const { userId: ownerId, username } = identity;
          if (subject.closedAt && subject.libraryDisposition) {
            return {
              ...identity,
              closedAt: subject.closedAt.toISOString(),
              libraryDisposition: subject.libraryDisposition,
            };
          }
          yield* requireAccountCanLoseAdminAccess(db, subject);
          const [closed] = yield* db
            .update(wsConnectUsers)
            .set({
              state: "closed",
              enabled: false,
              passwordHash: null,
              legacyTeamJoinOnEnable: false,
              closedAt: timeOfStatement,
              libraryDisposition: "kept",
            })
            .where(eq(userId, ownerId))
            .returning({ closedAt: wsConnectUsers.closedAt });
          if (!closed?.closedAt)
            return yield* Effect.die("PostgreSQL did not return the tombstone");
          const sessionsRevoked = yield* revokeSessions(ownerId);
          const invitationsRevoked = yield* discardInvitations(ownerId);
          const membershipsRemoved = yield* db
            .delete(wsConnectTeamMembers)
            .where(eq(wsConnectTeamMembers.userId, ownerId))
            .returning({ teamId: wsConnectTeamMembers.teamId });
          const grantsRevoked = yield* revokeTeamHostGrants(
            db,
            eq(wsTeamHostGrants.accountId, ownerId),
          );
          yield* appendAuditEvent(db, {
            actor,
            action: "account.close",
            targetType: "account",
            targetId: ownerId,
            details: {
              before: { accountState: subject.state, enabled: subject.enabled, username },
              after: {
                accountState: "closed",
                enabled: false,
                username,
                libraryDisposition: "kept",
              },
              sessionsRevoked,
              invitationsRevoked,
              membershipsRemoved: membershipsRemoved.length,
              grantsRevoked,
            },
          });
          return {
            ...identity,
            closedAt: closed.closedAt.toISOString(),
            libraryDisposition: "kept" as const,
          };
        }),
    );
  }, persisted("closeUser"));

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
    setDisplayName,
    listSessions,
    withAccountSession,
    logout,
    logoutAll,
    changePassword,
    listUsers,
    issueInvitation,
    listInvitations,
    revokeInvitation,
    redeemInvitation,
    authorizeActivation,
    completeActivation,
    setUserStatus,
    setUserRole,
    updateUser,
    closeUser,
    pruneExpiredSessions,
    startAuditCleanup: auditPruner.start("startup"),
    awaitAuditCleanup: auditPruner.awaitIdle,
  });
});

export const makeLayer = (options?: AuditPrunerOptions) => Layer.effect(LocalAuth, make(options));
export const layer = makeLayer();
