import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  wsVaultKekCanaries,
  wsVaultRecoveryReceipts,
  wsVaultState,
} from "../persistence/wsConnectVaultSchema.ts";
import type { VaultCanary } from "./vaultCrypto.ts";

export class VaultStateError extends Schema.TaggedError<VaultStateError>()("VaultStateError", {
  message: Schema.String,
}) {}

export const withLockedState = Effect.fn("wsConnect.vaultState.withLockedState")(function* <
  A,
  E,
  R,
>(
  strength: "share" | "update",
  use: (state: typeof wsVaultState.$inferSelect) => Effect.Effect<A, E, R>,
) {
  const db = yield* RelayDb.RelayDb;
  return yield* db.$client.withTransaction(
    Effect.gen(function* () {
      const [state] = yield* db
        .select()
        .from(wsVaultState)
        .where(eq(wsVaultState.singleton, 1))
        .for(strength);
      if (!state)
        return yield* new VaultStateError({ message: "WS Connect Vault state is missing." });
      return yield* use(state);
    }),
  );
});

export const readCanaries = Effect.fn("wsConnect.vaultState.readCanaries")(function* (
  limit: number,
) {
  const db = yield* RelayDb.RelayDb;
  return yield* db
    .select({
      keyId: wsVaultKekCanaries.kekId,
      nonce: wsVaultKekCanaries.nonce,
      ciphertext: wsVaultKekCanaries.ciphertext,
    })
    .from(wsVaultKekCanaries)
    .orderBy(wsVaultKekCanaries.kekId)
    .limit(limit);
});

export const activateFirstKey = Effect.fn("wsConnect.vaultState.activateFirstKey")(function* (
  canary: VaultCanary,
) {
  const db = yield* RelayDb.RelayDb;
  yield* db.insert(wsVaultKekCanaries).values({
    kekId: canary.keyId,
    nonce: canary.nonce,
    ciphertext: canary.ciphertext,
  });
  const activated = yield* db
    .update(wsVaultState)
    .set({
      lifecycle: "ready",
      authorityMode: "disabled",
      activeKekId: canary.keyId,
      kekGeneration: 1n,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(and(eq(wsVaultState.singleton, 1), eq(wsVaultState.lifecycle, "unprovisioned")))
    .returning({ singleton: wsVaultState.singleton });
  if (activated.length !== 1) {
    return yield* new VaultStateError({ message: "WS Connect Vault is no longer unprovisioned." });
  }
});

export const enterRestoreRecovery = Effect.fn("wsConnect.vaultState.enterRestoreRecovery")(
  function* (previousIncarnation: string) {
    const db = yield* RelayDb.RelayDb;
    const [updated] = yield* db
      .update(wsVaultState)
      .set({
        lifecycle: "recovery",
        authorityMode: "disabled",
        restoreIncarnation: sql`pg_catalog.gen_random_uuid()`,
        updatedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(wsVaultState.singleton, 1),
          eq(wsVaultState.restoreIncarnation, previousIncarnation),
        ),
      )
      .returning({ incarnation: wsVaultState.restoreIncarnation });
    if (!updated || updated.incarnation === previousIncarnation) {
      return yield* new VaultStateError({
        message: "Could not create a fresh restore incarnation.",
      });
    }
    yield* db.delete(wsVaultRecoveryReceipts);
  },
);
