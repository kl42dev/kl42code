import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  wsVaultKekCanaries,
  wsVaultRecoveryReceipts,
  wsVaultState,
} from "../persistence/wsConnectVaultSchema.ts";
import { authenticatesVaultCanary, type VaultCanary } from "./vaultCrypto.ts";
import type { VaultRing } from "./vaultKeyFiles.ts";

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

interface RecoveryState {
  readonly lifecycle: typeof wsVaultState.$inferSelect.lifecycle;
  readonly authorityMode: typeof wsVaultState.$inferSelect.authorityMode;
  readonly restoreIncarnation: string;
  readonly kekGeneration: bigint;
  readonly activeKekId: string | null;
  readonly revision: string;
}

interface RecoveryReceipt {
  readonly restoreIncarnation: string;
  readonly evidenceDigest: Uint8Array;
  readonly kekGeneration: bigint;
  readonly operatorLabel: string;
  readonly revision: string;
}

export function decideRecoveryExit(input: {
  readonly state: RecoveryState;
  readonly receipt: RecoveryReceipt | undefined;
  readonly canaries: ReadonlyArray<VaultCanary>;
  readonly ring: VaultRing | undefined;
  readonly hasItems: boolean;
  readonly previous?: { readonly state: RecoveryState; readonly receipt: RecoveryReceipt };
}) {
  const { state, receipt, canaries, ring, hasItems, previous } = input;
  if (state.lifecycle !== "recovery" || state.authorityMode !== "disabled") {
    return { ok: false, reason: "not_recovering" } as const;
  }
  if (
    !receipt ||
    receipt.restoreIncarnation !== state.restoreIncarnation ||
    receipt.kekGeneration !== state.kekGeneration
  ) {
    return { ok: false, reason: "receipt_missing" } as const;
  }
  if (
    previous &&
    (previous.state.revision !== state.revision ||
      previous.state.restoreIncarnation !== state.restoreIncarnation ||
      previous.state.kekGeneration !== state.kekGeneration ||
      previous.state.activeKekId !== state.activeKekId ||
      previous.receipt.revision !== receipt.revision ||
      previous.receipt.operatorLabel !== receipt.operatorLabel ||
      !Buffer.from(previous.receipt.evidenceDigest).equals(receipt.evidenceDigest))
  ) {
    return { ok: false, reason: "proof_changed" } as const;
  }
  if (state.kekGeneration === 0n) {
    return state.activeKekId === null && canaries.length === 0 && !hasItems
      ? ({ ok: true, lifecycle: "unprovisioned" } as const)
      : ({ ok: false, reason: "not_empty" } as const);
  }
  if (
    !ring ||
    ring.generation !== state.kekGeneration ||
    ring.activeKeyId !== state.activeKekId ||
    !ring.keys.has(ring.activeKeyId)
  ) {
    return { ok: false, reason: "ring_mismatch" } as const;
  }
  if (
    canaries.length !== ring.keys.size ||
    new Set(canaries.map(({ keyId }) => keyId)).size !== ring.keys.size ||
    !canaries.every((canary) => {
      const key = ring.keys.get(canary.keyId);
      return key !== undefined && authenticatesVaultCanary(canary, key);
    })
  ) {
    return { ok: false, reason: "canary_mismatch" } as const;
  }
  return { ok: true, lifecycle: "ready" } as const;
}
