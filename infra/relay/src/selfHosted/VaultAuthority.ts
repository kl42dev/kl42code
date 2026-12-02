import { sql } from "drizzle-orm";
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
