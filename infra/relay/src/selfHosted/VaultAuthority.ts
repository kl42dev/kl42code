import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import * as RelayDb from "../db.ts";
import { wsVaultAccounts } from "../persistence/wsConnectVaultSchema.ts";

export const resetRestoredAccounts = Effect.fn("wsConnect.vaultAuthority.resetRestoredAccounts")(
  function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.$client`
      SELECT count(*) FROM (SELECT user_id FROM ws_vault_accounts ORDER BY user_id FOR UPDATE) AS locked
    `;
    yield* db.update(wsVaultAccounts).set({
      admittedIncarnation: null,
      recoveredIncarnation: null,
      authEpoch: sql`${wsVaultAccounts.authEpoch} + 1`,
    });
  },
);

export const lockRecoveryAccounts = Effect.fn("wsConnect.vaultAuthority.lockRecoveryAccounts")(
  function* (userId?: string) {
    const db = yield* RelayDb.RelayDb;
    return yield* db
      .select({
        userId: wsVaultAccounts.userId,
        recoveredIncarnation: wsVaultAccounts.recoveredIncarnation,
        admittedIncarnation: wsVaultAccounts.admittedIncarnation,
      })
      .from(wsVaultAccounts)
      .where(userId === undefined ? undefined : eq(wsVaultAccounts.userId, userId))
      .orderBy(wsVaultAccounts.userId)
      .for("update");
  },
);

export const replaceAccountAuthority = Effect.fn(
  "wsConnect.vaultAuthority.replaceAccountAuthority",
)(function* (userId: string, recoveredIncarnation: string | null = null) {
  const db = yield* RelayDb.RelayDb;
  yield* db
    .insert(wsVaultAccounts)
    .values({ userId, recoveredIncarnation, admittedIncarnation: null, authEpoch: 2n })
    .onConflictDoUpdate({
      target: wsVaultAccounts.userId,
      set: {
        recoveredIncarnation,
        admittedIncarnation: null,
        authEpoch: sql`${wsVaultAccounts.authEpoch} + 1`,
      },
    });
});
