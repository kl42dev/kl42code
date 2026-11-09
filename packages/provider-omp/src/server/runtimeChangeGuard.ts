import { ProviderDriverKind, ServerProviderUpdateError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

export const makeRuntimeChangeGuard = Effect.fn("makeRuntimeChangeGuard")(function* () {
  const state = yield* Ref.make({ sessions: 0, retiring: false, disposed: false });
  const lifetime = yield* Semaphore.make(1);
  // Reconciliation must finish closing this scope before it can create a replacement.
  yield* Effect.addFinalizer(() =>
    lifetime.withPermits(1)(Ref.update(state, (value) => ({ ...value, disposed: true }))),
  );
  const busy = () =>
    new ServerProviderUpdateError({
      provider: ProviderDriverKind.make("omp"),
      reason:
        "WS OMP was staged, but this provider still has open sessions or is changing runtime. Close its sessions and retry; no agents were stopped.",
    });
  const acquire = Ref.modify(state, (value) =>
    value.retiring || value.disposed
      ? ([false, value] as const)
      : ([true, { ...value, sessions: value.sessions + 1 }] as const),
  ).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(busy()))));
  const release = Ref.update(state, (value) => ({ ...value, sessions: value.sessions - 1 }));
  return {
    withSession: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireRelease(acquire, () => release).pipe(Effect.andThen(effect)),
    change: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      lifetime.withPermits(1)(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const claimed = yield* Ref.modify(state, (value) =>
              value.sessions || value.retiring || value.disposed
                ? ([false, value] as const)
                : ([true, { ...value, retiring: true }] as const),
            );
            if (!claimed) return yield* busy();
            return yield* restore(effect).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? Ref.update(state, (value) => ({ ...value, retiring: false }))
                  : Effect.void,
              ),
            );
          }),
        ),
      ),
  };
});
