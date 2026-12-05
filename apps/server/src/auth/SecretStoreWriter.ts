import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import type { SecretStoreLayoutLeaseWitness } from "./SecretStoreAdmission.ts";
import {
  reserveStoreWriter,
  SecretStoreLockError,
  type LayoutLockLease,
} from "./SecretStoreLock.ts";

const writerError = (
  layout: SecretStoreLayoutLeaseWitness,
  cause: unknown,
): SecretStoreLockError =>
  cause instanceof SecretStoreLockError
    ? cause
    : new SecretStoreLockError({
        reason: "unsafe_lock",
        stateDir: layout.stateDir,
        lockPath: layout.stateDir,
        message: "The writer lease could not verify the active secret-store layout.",
      });

export const withStoreWriter = Effect.fn("SecretStoreWriter.withStoreWriter")(function* <A, E, R>(
  layout: SecretStoreLayoutLeaseWitness,
  use: (writer: LayoutLockLease) => Effect.Effect<A, E, R>,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const reservation = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            layout.assertHeld(layout.stateDir);
            return reserveStoreWriter(layout.stateDir, () => Semaphore.makeUnsafe(1));
          },
          catch: (cause) => writerError(layout, cause),
        }),
        (reserved) => Effect.sync(reserved.release),
      );
      return yield* reservation.coordination.withPermit(
        Effect.scoped(
          Effect.acquireRelease(
            Effect.try({
              try: () => {
                layout.assertHeld(layout.stateDir);
                return reservation.acquire();
              },
              catch: (cause) => writerError(layout, cause),
            }),
            (writer) => Effect.sync(writer.release),
          ).pipe(
            Effect.retry({
              schedule: Schedule.spaced("25 millis"),
              while: (error) => error.reason === "busy" && error.cause !== undefined,
            }),
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () =>
                Effect.fail(
                  new SecretStoreLockError({
                    reason: "busy",
                    stateDir: layout.stateDir,
                    lockPath: layout.stateDir,
                    message: "The secret-store writer is busy. Retry the operation.",
                  }),
                ),
            }),
            Effect.flatMap(use),
          ),
        ),
      );
    }),
  );
});
