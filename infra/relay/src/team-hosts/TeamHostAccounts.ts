import { sha256 } from "@noble/hashes/sha2";
import type { WsConnectRole } from "@t3tools/contracts/wsConnectAuth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { lockAccounts } from "../selfHosted/AdminGuard.ts";

export class TeamHostAccountLookupError extends Schema.TaggedError<
  TeamHostAccountLookupError,
  { readonly brand: unique symbol }
>()("TeamHostAccountLookupError", { cause: Schema.Defect() }) {
  override get message() {
    return "WS Connect team host account lookup failed.";
  }
}

type SessionAuthority = {
  readonly role: WsConnectRole;
  readonly expiresAtEpochMs: number;
};

export class TeamHostAccounts extends Context.Service<
  TeamHostAccounts,
  {
    readonly readSession: (
      bearer: Redacted.Redacted<string>,
    ) => Effect.Effect<SessionAuthority | undefined, TeamHostAccountLookupError>;
    readonly lockSession: (
      bearer: Redacted.Redacted<string>,
      subjectId?: string,
    ) => Effect.Effect<
      | (SessionAuthority & {
          readonly userId: string;
          readonly username: string;
          readonly subjectEnabled: boolean | undefined;
        })
      | undefined,
      TeamHostAccountLookupError
    >;
  }
>()("t3code-relay/team-hosts/TeamHostAccounts") {}

const isLocalToken = /^[A-Za-z0-9_-]{43}$/u;
const isLocalId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const lookupFailed = (cause: unknown) => new TeamHostAccountLookupError({ cause });
const bearerDigest = (bearer: Redacted.Redacted<string>) => {
  const token = Redacted.value(bearer);
  return isLocalToken.test(token) ? Hex.encode(sha256(new TextEncoder().encode(token))) : undefined;
};

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const sql = db.$client;

  const readSession = Effect.fn("wsConnect.teamHosts.readSession")(function* (
    bearer: Redacted.Redacted<string>,
  ) {
    const digest = bearerDigest(bearer);
    if (!digest) return undefined;
    const [session] = yield* sql<SessionAuthority>`
      SELECT users.role, (extract(epoch FROM sessions.expires_at) * 1000)::double precision AS "expiresAtEpochMs"
      FROM ws_connect_sessions AS sessions
      INNER JOIN ws_connect_users AS users USING (user_id)
      WHERE sessions.token_digest = ${digest} AND users.enabled AND users.state = 'active'
    `;
    return session;
  }, Effect.mapError(lookupFailed));

  const lockSession = Effect.fn("wsConnect.teamHosts.lockSession")(function* (
    bearer: Redacted.Redacted<string>,
    subjectId?: string,
  ) {
    const digest = bearerDigest(bearer);
    if (!digest) return undefined;
    const [candidate] = yield* sql<{ readonly userId: string }>`
      SELECT user_id AS "userId" FROM ws_connect_sessions WHERE token_digest = ${digest}
    `;
    if (!candidate) return undefined;

    // LocalAuth locks the account before revoking sessions. Re-read after waiting for that lock.
    const ids =
      subjectId !== undefined && isLocalId.test(subjectId)
        ? [candidate.userId, subjectId]
        : [candidate.userId];
    const accounts = yield* lockAccounts(db, ids, "share");
    const account = accounts.find(({ userId }) => userId === candidate.userId);
    if (!account?.enabled || account.state !== "active") return undefined;
    const [session] = yield* sql<{ readonly expiresAtEpochMs: number }>`
      SELECT (extract(epoch FROM expires_at) * 1000)::double precision AS "expiresAtEpochMs"
      FROM ws_connect_sessions
      WHERE token_digest = ${digest} AND user_id = ${candidate.userId}
      FOR SHARE
    `;
    // Pending and closed accounts keep their rows; to this API they do not exist.
    const subject = accounts.find(({ userId }) => userId === subjectId);
    const subjectEnabled = subject?.state === "active" ? subject.enabled : undefined;
    return (
      session && {
        userId: account.userId,
        username: account.username,
        role: account.role,
        ...session,
        subjectEnabled,
      }
    );
  }, Effect.mapError(lookupFailed));

  return TeamHostAccounts.of({ readSession, lockSession });
});

export const layer = Layer.effect(TeamHostAccounts, make);
