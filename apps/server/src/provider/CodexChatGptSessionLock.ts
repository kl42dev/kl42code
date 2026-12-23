// @effect-diagnostics nodeBuiltinImport:off - Credential leases coordinate Node server processes.
import * as NodePath from "node:path";
import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { lock } from "proper-lockfile";

import {
  ensureProtectedDirectoryAsync,
  isProtectedDirectoryError,
} from "../auth/protectedDirectory.ts";

const LOCK_STALE_MS = 120_000;
const LOCK_UPDATE_MS = 10_000;
const LOCK_MAX_RETRIES = 80;
const LOCK_RETRY_DELAY = "500 millis" as const;

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

type SingleAcquireResult =
  | { readonly _tag: "acquired"; readonly release: () => Promise<void> }
  | { readonly _tag: "locked" };

/** Keep rotating tokens and their active profile atomic across servers sharing a secret store. */
export const withChatGptSessionLock = <A, E, R>(
  locksDirectory: string | undefined,
  key: string,
  instanceId: ProviderInstanceId,
  task: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderSetupError, R> => {
  if (!locksDirectory) return task;
  const failure = (cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "credential-lock",
      detail: isProtectedDirectoryError(cause)
        ? cause.message
        : "Could not lock the ChatGPT connection for an update. Try again.",
    });
  const lockTarget = NodePath.join(locksDirectory, `codex-chatgpt-${key}`);

  return Effect.scoped(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      yield* Effect.tryPromise({
        try: () => ensureProtectedDirectoryAsync(locksDirectory, platform),
        catch: failure,
      });

      const compromised = yield* Deferred.make<never, ProviderSetupError>();
      const services = yield* Effect.context<never>();

      // Single non-blocking acquire per attempt keeps retry sleep interruptible so Stop never waits on a lease.
      let acquired = false;
      for (let attempt = 0; attempt <= LOCK_MAX_RETRIES; attempt += 1) {
        const result = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async (): Promise<SingleAcquireResult> => {
              try {
                const release = await lock(lockTarget, {
                  realpath: false,
                  stale: LOCK_STALE_MS,
                  update: LOCK_UPDATE_MS,
                  retries: 0,
                  onCompromised: () =>
                    Effect.runSyncWith(services)(Deferred.fail(compromised, failure())),
                });
                return { _tag: "acquired", release };
              } catch (error) {
                if (errnoCodeOf(error) === "ELOCKED") {
                  return { _tag: "locked" };
                }
                throw error;
              }
            },
            catch: failure,
          }),
          (outcome) =>
            outcome._tag === "acquired"
              ? Effect.tryPromise({
                  try: () => outcome.release(),
                  catch: failure,
                }).pipe(Effect.ignore)
              : Effect.void,
        );
        if (result._tag === "acquired") {
          acquired = true;
          break;
        }
        if (attempt < LOCK_MAX_RETRIES) {
          yield* Effect.sleep(LOCK_RETRY_DELAY);
        }
      }

      if (!acquired) {
        return yield* failure();
      }
      return yield* Effect.raceFirst(task, Deferred.await(compromised));
    }),
  );
};
