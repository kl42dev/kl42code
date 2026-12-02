import * as Effect from "effect/Effect";

import * as RelayDb from "../db.ts";
import * as TeamHostAccess from "../team-hosts/TeamHostAccess.ts";
import { lockInstallation } from "./AdminGuard.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as VaultAudit from "./VaultAudit.ts";
import * as VaultState from "./VaultState.ts";

export const fenceRestoredAuthority = Effect.fn("wsConnect.vaultRecovery.fence")(function* () {
  const db = yield* RelayDb.RelayDb;
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      yield* lockInstallation(db);
      yield* VaultState.withLockedState("update", (state) =>
        Effect.gen(function* () {
          yield* LocalAuth.revokeRestoredCredentials();
          yield* TeamHostAccess.revokeRestoredAccess();
          yield* VaultState.enterRestoreRecovery(state.restoreIncarnation);
          yield* VaultAudit.appendRecoveryFence;
        }),
      );
    }),
  );
});

export const fenceQuarantine = Effect.fn("wsConnect.vaultRecovery.fenceQuarantine")(function* (
  target: Database.DatabaseTarget,
) {
  const db = yield* RelayDb.RelayDb;
  yield* db.$client.withTransaction(
    Database.assertQuarantineDatabase(target).pipe(
      Effect.andThen(Database.assertMigrationLedger()),
      Effect.andThen(fenceRestoredAuthority()),
    ),
  );
});
