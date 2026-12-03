import { and, eq, exists, getTableColumns, ne, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  wsVaultKekCanaries,
  wsVaultRecoveryReceipts,
  wsVaultState,
} from "../persistence/wsConnectVaultSchema.ts";
import { authenticatesVaultCanary, type VaultCanary } from "./vaultCrypto.ts";
import {
  decodeVaultRing,
  maximumRingBytes,
  readVaultFile,
  vaultPathsOverlap,
  VaultKeyFileError,
  type VaultRing,
} from "./vaultKeyFiles.ts";

export class VaultStateError extends Schema.TaggedError<VaultStateError>()("VaultStateError", {
  message: Schema.String,
}) {}

export const lockState = Effect.fn("wsConnect.vaultState.lockState")(function* (
  strength: "share" | "update",
) {
  const db = yield* RelayDb.RelayDb;
  const [state] = yield* db
    .select({
      ...getTableColumns(wsVaultState),
      revision: sql<string>`xmin::text || ':' || ${wsVaultState.updatedAt}::text`,
    })
    .from(wsVaultState)
    .where(eq(wsVaultState.singleton, 1))
    .for(strength);
  if (!state) return yield* new VaultStateError({ message: "WS Connect Vault state is missing." });
  return state;
});

export type LockedState = Effect.Success<ReturnType<typeof lockState>>;

export function isExceptionMode(state: Pick<LockedState, "lifecycle" | "authorityMode">): boolean {
  return state.lifecycle === "ready" && state.authorityMode === "exception";
}

export const withLockedState = Effect.fn("wsConnect.vaultState.withLockedState")(function* <
  A,
  E,
  R,
>(strength: "share" | "update", use: (state: LockedState) => Effect.Effect<A, E, R>) {
  const db = yield* RelayDb.RelayDb;
  return yield* db.$client.withTransaction(lockState(strength).pipe(Effect.flatMap(use)));
});

export const lockedStateQuery = (db: RelayDb.RelayDb["Service"]) =>
  db
    .$with("locked_vault_state")
    .as(db.select().from(wsVaultState).where(eq(wsVaultState.singleton, 1)).for("share"));

export const ordinaryTrafficAvailable = (db: RelayDb.RelayDb["Service"]) =>
  exists(
    db
      .select({ singleton: wsVaultState.singleton })
      .from(wsVaultState)
      .where(and(eq(wsVaultState.singleton, 1), ne(wsVaultState.lifecycle, "recovery"))),
  );

export const invalidateRecoveryReceipt = Effect.fn(
  "wsConnect.vaultState.invalidateRecoveryReceipt",
)(function* (restoreIncarnation: string) {
  const db = yield* RelayDb.RelayDb;
  yield* db
    .delete(wsVaultRecoveryReceipts)
    .where(eq(wsVaultRecoveryReceipts.restoreIncarnation, restoreIncarnation));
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
  const [activated] = yield* db
    .update(wsVaultState)
    .set({
      lifecycle: "ready",
      authorityMode: "disabled",
      activeKekId: canary.keyId,
      kekGeneration: 1n,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(and(eq(wsVaultState.singleton, 1), eq(wsVaultState.lifecycle, "unprovisioned")))
    .returning({ restoreIncarnation: wsVaultState.restoreIncarnation });
  if (!activated) {
    return yield* new VaultStateError({ message: "WS Connect Vault is no longer unprovisioned." });
  }
  yield* db
    .delete(wsVaultRecoveryReceipts)
    .where(
      and(
        eq(wsVaultRecoveryReceipts.restoreIncarnation, activated.restoreIncarnation),
        eq(wsVaultRecoveryReceipts.kekGeneration, 0n),
      ),
    );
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

export const readRecoveryReceipt = Effect.fn("wsConnect.vaultState.readRecoveryReceipt")(function* (
  restoreIncarnation: string,
) {
  const db = yield* RelayDb.RelayDb;
  const [receipt] = yield* db
    .select({
      restoreIncarnation: wsVaultRecoveryReceipts.restoreIncarnation,
      evidenceDigest: wsVaultRecoveryReceipts.evidenceDigest,
      kekGeneration: wsVaultRecoveryReceipts.kekGeneration,
      operatorLabel: wsVaultRecoveryReceipts.operatorLabel,
      revision: sql<string>`xmin::text || ':' || ${wsVaultRecoveryReceipts.reconciledAt}::text`,
    })
    .from(wsVaultRecoveryReceipts)
    .where(eq(wsVaultRecoveryReceipts.restoreIncarnation, restoreIncarnation));
  return receipt;
});

export const saveRecoveryReceipt = Effect.fn("wsConnect.vaultState.saveRecoveryReceipt")(function* (
  state: LockedState,
  evidenceDigest: Uint8Array,
  operatorLabel: string,
) {
  const db = yield* RelayDb.RelayDb;
  const evidence = {
    evidenceDigest,
    kekGeneration: state.kekGeneration,
    operatorLabel,
    reconciledAt: sql`statement_timestamp()`,
  };
  yield* db
    .insert(wsVaultRecoveryReceipts)
    .values({ restoreIncarnation: state.restoreIncarnation, ...evidence })
    .onConflictDoUpdate({ target: wsVaultRecoveryReceipts.restoreIncarnation, set: evidence });
});

export const commitRecoveryExit = Effect.fn("wsConnect.vaultState.commitRecoveryExit")(function* (
  next: Extract<ReturnType<typeof decideRecoveryExit>, { readonly ok: true }>,
) {
  const db = yield* RelayDb.RelayDb;
  yield* db
    .update(wsVaultState)
    .set({
      lifecycle: next.lifecycle,
      authorityMode: "disabled",
      updatedAt: sql`statement_timestamp()`,
    })
    .where(eq(wsVaultState.singleton, 1));
});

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

type KeyState = Pick<RecoveryState, "kekGeneration" | "activeKekId">;

export function matchesKeyWitness(state: KeyState, ring: VaultRing): boolean {
  return (
    ring.generation === state.kekGeneration &&
    ring.activeKeyId === state.activeKekId &&
    ring.keys.has(ring.activeKeyId)
  );
}

function authenticatesCanaries(canaries: ReadonlyArray<VaultCanary>, ring: VaultRing) {
  return (
    canaries.length === ring.keys.size &&
    new Set(canaries.map(({ keyId }) => keyId)).size === ring.keys.size &&
    canaries.every((canary) => {
      const key = ring.keys.get(canary.keyId);
      return key !== undefined && authenticatesVaultCanary(canary, key);
    })
  );
}

export const readVerifiedKeyWitness = Effect.fn("wsConnect.vaultState.readVerifiedKeyWitness")(
  function* (state: LockedState, ring: VaultRing | undefined) {
    if (!ring || !matchesKeyWitness(state, ring)) return undefined;
    const canaries = yield* readCanaries(ring.keys.size + 1);
    return authenticatesCanaries(canaries, ring) ? ring : undefined;
  },
);

export function loadConfiguredKeyring(
  liveFile: string | undefined,
  signerFile: string | undefined,
) {
  if (liveFile === undefined) return { status: "absent" } as const;
  try {
    if (signerFile && vaultPathsOverlap(liveFile, signerFile)) {
      throw new VaultKeyFileError("Use separate paths for the Vault keyring and Team Host signer.");
    }
    const { bytes, target } = readVaultFile(liveFile, maximumRingBytes);
    try {
      return { status: "loaded", ring: decodeVaultRing(bytes), target } as const;
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    return {
      status: "refused",
      message:
        error instanceof VaultKeyFileError
          ? error.message
          : "The configured Vault keyring could not be opened safely.",
    } as const;
  }
}

export const verifyExceptionKey = Effect.fn("wsConnect.vaultState.verifyExceptionKey")(function* (
  state: LockedState,
  liveFile: string | undefined,
  signerFile: string | undefined,
) {
  if (!isExceptionMode(state)) return undefined;
  const loaded = loadConfiguredKeyring(liveFile, signerFile);
  if (loaded.status !== "loaded") {
    return yield* new VaultStateError({
      message:
        loaded.status === "refused"
          ? loaded.message
          : "Set WS_CONNECT_VAULT_KEY_FILE to the absolute path of the Vault keyring.",
    });
  }
  const ring = yield* readVerifiedKeyWitness(state, loaded.ring);
  if (!ring) {
    return yield* new VaultStateError({
      message:
        "The Vault keyring does not match the database. Verify the matching escrow before serving.",
    });
  }
  return { ring, expectedIncarnation: state.restoreIncarnation };
});

export type VaultModeCommand = "enable" | "disable";

export function decideVaultModeTransition({
  command,
  state,
  ring,
  currentReceipt,
}: {
  readonly command: VaultModeCommand;
  readonly state: Omit<RecoveryState, "revision" | "restoreIncarnation">;
  readonly ring: VaultRing | undefined;
  readonly currentReceipt: Pick<RecoveryReceipt, "kekGeneration"> | undefined;
}) {
  if (state.lifecycle !== "ready") return { kind: "refuse", reason: "not_ready" } as const;
  const enable = command === "enable";
  if (state.authorityMode !== (enable ? "disabled" : "exception")) {
    return { kind: "refuse", reason: "wrong_mode" } as const;
  }
  if (!ring || !matchesKeyWitness(state, ring)) {
    return { kind: "refuse", reason: "ring_mismatch" } as const;
  }
  if (currentReceipt && currentReceipt.kekGeneration !== state.kekGeneration) {
    return { kind: "refuse", reason: "invalid_receipt" } as const;
  }
  return {
    kind: "change",
    mode: enable ? "exception" : "disabled",
    revokeCredentials: "sessions_and_resets",
    audit: enable ? "authority_enable" : "authority_disable",
  } as const;
}

export const commitModeTransition = Effect.fn("wsConnect.vaultState.commitModeTransition")(
  function* (next: Extract<ReturnType<typeof decideVaultModeTransition>, { kind: "change" }>) {
    const db = yield* RelayDb.RelayDb;
    yield* db
      .update(wsVaultState)
      .set({ authorityMode: next.mode, updatedAt: sql`statement_timestamp()` })
      .where(eq(wsVaultState.singleton, 1));
  },
);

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
  if (!ring || !matchesKeyWitness(state, ring)) {
    return { ok: false, reason: "ring_mismatch" } as const;
  }
  if (!authenticatesCanaries(canaries, ring)) {
    return { ok: false, reason: "canary_mismatch" } as const;
  }
  return { ok: true, lifecycle: "ready" } as const;
}
