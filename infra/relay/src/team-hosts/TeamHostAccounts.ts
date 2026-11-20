import { sha256 } from "@noble/hashes/sha2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";

import * as RelayDb from "../db.ts";

export class TeamHostAccountLookupError extends Schema.TaggedError<
  TeamHostAccountLookupError,
  { readonly brand: unique symbol }
>()("TeamHostAccountLookupError", { cause: Schema.Defect() }) {
  override get message() {
    return "WS Connect team host account lookup failed.";
  }
}

interface LocalAccount {
  readonly userId: string;
  readonly role: "admin" | "member";
  readonly enabled: boolean;
}

export class TeamHostAccounts extends Context.Service<
  TeamHostAccounts,
  {
    readonly lockSession: (
      bearer: Redacted.Redacted<string>,
    ) => Effect.Effect<
      (Pick<LocalAccount, "userId" | "role"> & { readonly expiresAtEpochMs: number }) | undefined,
      TeamHostAccountLookupError
    >;
    readonly lockAccount: (
      userId: string,
    ) => Effect.Effect<boolean | undefined, TeamHostAccountLookupError>;
  }
>()("t3code-relay/team-hosts/TeamHostAccounts") {}

const isLocalToken = /^[A-Za-z0-9_-]{43}$/u;
const isLocalId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const lookupFailed = (cause: SqlError) => new TeamHostAccountLookupError({ cause });

const make = Effect.gen(function* () {
  const { $client: sql } = yield* RelayDb.RelayDb;

  const lockUser = Effect.fn("wsConnect.teamHosts.lockUser")(function* (userId: string) {
    const [account] = yield* sql<LocalAccount>`
      SELECT user_id AS "userId", role, enabled
      FROM ws_connect_users WHERE user_id = ${userId} FOR SHARE
    `.pipe(Effect.mapError(lookupFailed));
    return account;
  });

  const lockSession = Effect.fn("wsConnect.teamHosts.lockSession")(function* (
    bearer: Redacted.Redacted<string>,
  ) {
    const token = Redacted.value(bearer);
    if (!isLocalToken.test(token)) return undefined;
    const digest = Hex.encode(sha256(new TextEncoder().encode(token)));
    const [candidate] = yield* sql<{ readonly userId: string }>`
      SELECT user_id AS "userId" FROM ws_connect_sessions WHERE token_digest = ${digest}
    `.pipe(Effect.mapError(lookupFailed));
    if (!candidate) return undefined;

    // LocalAuth locks the account before revoking sessions. Re-read after waiting for that lock.
    const account = yield* lockUser(candidate.userId);
    if (!account?.enabled) return undefined;
    const [session] = yield* sql<{ readonly expiresAtEpochMs: number }>`
      SELECT (extract(epoch FROM expires_at) * 1000)::double precision AS "expiresAtEpochMs"
      FROM ws_connect_sessions
      WHERE token_digest = ${digest} AND user_id = ${account.userId}
      FOR SHARE
    `.pipe(Effect.mapError(lookupFailed));
    return session && { userId: account.userId, role: account.role, ...session };
  });

  const lockAccount = Effect.fn("wsConnect.teamHosts.lockAccount")(function* (userId: string) {
    if (!isLocalId.test(userId)) return undefined;
    return (yield* lockUser(userId))?.enabled;
  });

  return TeamHostAccounts.of({ lockSession, lockAccount });
});

export const layer = Layer.effect(TeamHostAccounts, make);
