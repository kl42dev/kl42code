// @effect-diagnostics-next-line nodeBuiltinImport:off -- Vault files use a pure Node descriptor boundary shared with escrow.
import * as NodeCrypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as VaultAudit from "./VaultAudit.ts";
import * as VaultState from "./VaultState.ts";
import {
  authenticatesVaultCanary,
  generateVaultKey,
  sealVaultCanary,
  type VaultCanary,
} from "./vaultCrypto.ts";
import {
  assertDistinctVaultFiles,
  assertVaultFileTarget,
  assertVaultStagingTarget,
  captureVaultFileTarget,
  decodeVaultRing,
  encodeVaultCanary,
  encodeVaultRing,
  maximumCanaryBytes,
  maximumRingBytes,
  publishVaultFile,
  publishVaultStagingPair,
  readVaultFile,
  syncVaultFile,
  verifyVaultPair,
  vaultPathsOverlap,
  VaultKeyFileError,
  type VaultRing,
} from "./vaultKeyFiles.ts";

export class VaultKeyringError extends Schema.TaggedError<VaultKeyringError>()(
  "VaultKeyringError",
  {
    message: Schema.String,
  },
) {}

const mismatch = new VaultKeyringError({
  message:
    "The Vault keyring does not match the database. Verify the matching escrow before serving.",
});
const canaryLimit = Math.floor(maximumRingBytes / (36 + 44)) + 1;

function fileError(error: unknown): VaultKeyringError {
  return new VaultKeyringError({
    message:
      error instanceof VaultKeyFileError ? error.message : "The Vault key files could not be used.",
  });
}

function requireKeyPath(path: string | undefined): string {
  if (!path) {
    throw new VaultKeyFileError(
      "Set WS_CONNECT_VAULT_KEY_FILE to the absolute path of the Vault keyring.",
    );
  }
  return path;
}

function requireDistinctPath(path: string, reserved: string | undefined): void {
  if (reserved && vaultPathsOverlap(path, reserved)) {
    throw new VaultKeyFileError(
      "Keep the staged Vault files, live keyring and Team Host signer at separate paths.",
    );
  }
}

function keyStatus(ring: VaultRing) {
  return { generation: ring.generation.toString(), activeKeyId: ring.activeKeyId };
}

function requireMatch(
  state: { readonly kekGeneration: bigint; readonly activeKekId: string | null },
  canaries: ReadonlyArray<VaultCanary>,
  ring: VaultRing,
): boolean {
  return (
    ring.generation === state.kekGeneration &&
    ring.activeKeyId === state.activeKekId &&
    canaries.length === ring.keys.size &&
    new Set(canaries.map((canary) => canary.keyId)).size === ring.keys.size &&
    canaries.every((canary) => {
      const key = ring.keys.get(canary.keyId);
      return key !== undefined && authenticatesVaultCanary(canary, key);
    })
  );
}

export const prepare = Effect.fn("wsConnect.vaultKeyring.prepare")(function* (input: {
  readonly ringFile: string;
  readonly canaryFile: string;
  readonly liveFile: string | undefined;
  readonly signerFile: string | undefined;
}) {
  return yield* Effect.try({
    try: () => {
      const ringTarget = captureVaultFileTarget(input.ringFile);
      const canaryTarget = captureVaultFileTarget(input.canaryFile);
      assertVaultStagingTarget(ringTarget, input.liveFile, input.signerFile);
      assertVaultStagingTarget(canaryTarget, input.liveFile, input.signerFile);
      assertDistinctVaultFiles(ringTarget, canaryTarget);
      if (ringTarget.file || canaryTarget.file) {
        throw new VaultKeyFileError(
          "Choose two unused paths for the staged Vault keyring and canary.",
        );
      }
      const activeKeyId = NodeCrypto.randomUUID();
      const key = generateVaultKey();
      const ring = { generation: 1n, activeKeyId, keys: new Map([[activeKeyId, key]]) };
      const canary = sealVaultCanary(activeKeyId, key);
      const bytes = encodeVaultRing(ring);
      try {
        publishVaultStagingPair(ringTarget, bytes, canaryTarget, encodeVaultCanary(canary));
      } finally {
        bytes.fill(0);
      }
      return keyStatus(ring);
    },
    catch: fileError,
  });
});

export const activate = Effect.fn("wsConnect.vaultKeyring.activate")(function* (input: {
  readonly ringFile: string;
  readonly canaryFile: string;
  readonly liveFile: string | undefined;
  readonly signerFile: string | undefined;
  readonly operatorLabel: string;
}) {
  if (!VaultAudit.isOperatorLabel(input.operatorLabel)) {
    return yield* new VaultKeyringError({
      message:
        "Use a nonblank operator label of at most 64 UTF-8 bytes without control characters.",
    });
  }
  const candidate = yield* Effect.try({
    try: () => {
      const liveFile = requireKeyPath(input.liveFile);
      for (const path of [input.ringFile, input.canaryFile, liveFile]) {
        requireDistinctPath(path, input.signerFile);
      }
      const stagedRing = readVaultFile(input.ringFile, maximumRingBytes);
      try {
        const stagedCanary = readVaultFile(input.canaryFile, maximumCanaryBytes);
        assertDistinctVaultFiles(stagedRing.target, stagedCanary.target);
        const { ring, canary } = verifyVaultPair(stagedRing.bytes, stagedCanary.bytes);
        if (ring.generation !== 1n || ring.keys.size !== 1) {
          throw new VaultKeyFileError(
            "First Vault provisioning requires a generation-one keyring with one key.",
          );
        }
        return { stagedRing, stagedCanary, ring, canary, liveFile };
      } catch (error) {
        stagedRing.bytes.fill(0);
        throw error;
      }
    },
    catch: fileError,
  });

  return yield* VaultState.withLockedState("update", (state) =>
    Effect.gen(function* () {
      if (state.authorityMode !== "disabled" || state.lifecycle === "recovery") {
        return yield* new VaultKeyringError({
          message:
            "First Vault provisioning requires an offline unprovisioned relay or its completed activation.",
        });
      }
      const canaries = yield* VaultState.readCanaries(canaryLimit);
      const alreadyActivated = state.lifecycle === "ready";
      if (alreadyActivated) {
        const committed = canaries[0];
        if (
          !requireMatch(state, canaries, candidate.ring) ||
          !committed ||
          !Buffer.from(committed.nonce).equals(candidate.canary.nonce) ||
          !Buffer.from(committed.ciphertext).equals(candidate.canary.ciphertext)
        ) {
          return yield* mismatch;
        }
      } else if (
        state.lifecycle !== "unprovisioned" ||
        state.kekGeneration !== 0n ||
        state.activeKekId !== null ||
        canaries.length !== 0
      ) {
        return yield* mismatch;
      }

      yield* Effect.try({
        try: () => {
          assertVaultFileTarget(candidate.stagedRing.target);
          assertVaultFileTarget(candidate.stagedCanary.target);
          const live = captureVaultFileTarget(candidate.liveFile);
          assertDistinctVaultFiles(live, candidate.stagedRing.target);
          assertDistinctVaultFiles(live, candidate.stagedCanary.target);
          if (live.file) {
            const installed = readVaultFile(live.path, maximumRingBytes);
            try {
              assertVaultFileTarget(live);
              if (!installed.bytes.equals(candidate.stagedRing.bytes)) {
                throw new VaultKeyFileError(
                  "The installed Vault keyring differs from the staged keyring.",
                );
              }
              // A prior process may have linked the file before it synced the directory entry.
              if (!alreadyActivated) syncVaultFile(installed.target);
            } finally {
              installed.bytes.fill(0);
            }
          } else if (alreadyActivated) {
            throw new VaultKeyFileError(
              "Restore the matching Vault keyring from escrow before serving.",
            );
          } else {
            publishVaultFile(live, candidate.stagedRing.bytes);
          }
        },
        catch: fileError,
      });

      if (!alreadyActivated) {
        yield* VaultState.activateFirstKey(candidate.canary);
        yield* VaultAudit.appendInstallationEvent({
          action: "key_activate",
          operatorLabel: input.operatorLabel,
        });
      }
      return keyStatus(candidate.ring);
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => candidate.stagedRing.bytes.fill(0))));
});

export const verify = Effect.fn("wsConnect.vaultKeyring.verify")(function* (
  liveFile: string | undefined,
  signerFile: string | undefined,
  command: "serve" | "vault-verify" = "vault-verify",
) {
  if (command === "serve") yield* Database.assertMigrationLedger();
  return yield* VaultState.withLockedState("share", (state) =>
    Effect.gen(function* () {
      if (state.lifecycle === "unprovisioned") {
        if (command === "vault-verify") {
          return yield* new VaultKeyringError({ message: "WS Connect Vault is unprovisioned." });
        }
        if (
          state.authorityMode !== "disabled" ||
          state.kekGeneration !== 0n ||
          state.activeKekId !== null ||
          (yield* VaultState.readCanaries(1)).length !== 0
        ) {
          return yield* new VaultKeyringError({
            message: "The unprovisioned WS Connect Vault state is inconsistent.",
          });
        }
        if (liveFile !== undefined) {
          yield* Effect.try({
            try: () => {
              if (captureVaultFileTarget(liveFile).file) {
                throw new VaultKeyFileError(
                  "Resume the interrupted Vault activation with the exact staged pair before serving.",
                );
              }
              requireDistinctPath(liveFile, signerFile);
            },
            catch: fileError,
          });
        }
        return { status: undefined, witness: undefined };
      }
      if (command === "serve") yield* Database.assertServingRole();
      const witness = yield* VaultState.verifyExceptionKey(state, liveFile, signerFile);
      if (witness !== undefined) return { status: keyStatus(witness.ring), witness };
      if (state.lifecycle === "recovery") {
        return yield* new VaultKeyringError({ message: "WS Connect Vault is in recovery." });
      }
      if (state.lifecycle !== "ready" || state.authorityMode !== "disabled") {
        return yield* new VaultKeyringError({
          message: "The WS Connect Vault authority mode is unsupported.",
        });
      }
      const canaries = yield* VaultState.readCanaries(canaryLimit);
      const ring = yield* Effect.try({
        try: () => {
          const path = requireKeyPath(liveFile);
          requireDistinctPath(path, signerFile);
          const file = readVaultFile(path, maximumRingBytes);
          try {
            return decodeVaultRing(file.bytes);
          } finally {
            file.bytes.fill(0);
          }
        },
        catch: fileError,
      });
      if (!requireMatch(state, canaries, ring)) return yield* mismatch;
      return { status: keyStatus(ring), witness: undefined };
    }),
  ).pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: Effect.fn("wsConnect.vaultKeyring.mapStartupQueryError")(
        function* (error) {
          if (command !== "serve" || !Cause.isCause(error.cause)) return yield* error;
          const sqlError = Option.getOrUndefined(Cause.findErrorOption(error.cause));
          if (!SqlError.isSqlError(sqlError)) return yield* error;
          if (sqlError.reason._tag === "AuthorizationError") {
            return yield* Database.servingGrantsError;
          }
          const cause = sqlError.reason.cause;
          // PostgreSQL hides unqualified relations when the role lacks schema USAGE.
          if (Predicate.hasProperty(cause, "code") && cause.code === "42P01") {
            const { $client: sql } = yield* RelayDb.RelayDb;
            const [access] = yield* sql<{ allowed: boolean }>`
              SELECT pg_catalog.has_schema_privilege('public', 'USAGE') AS allowed
            `.pipe(Effect.orElseSucceed(() => []));
            if (access?.allowed === false) return yield* Database.servingGrantsError;
          }
          return yield* error;
        },
      ),
    }),
  );
});
