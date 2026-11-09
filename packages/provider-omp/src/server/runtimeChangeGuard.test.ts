import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { makeRuntimeChangeGuard } from "./runtimeChangeGuard.ts";

it.effect(
  "defers the first runtime switch while sessions are open and rejects new opens after retiring",
  () =>
    Effect.gen(function* () {
      const guard = yield* makeRuntimeChangeGuard();
      let switched = false;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* guard.withSession(Effect.void);
          const blocked = yield* guard
            .change(
              Effect.sync(() => {
                switched = true;
              }),
            )
            .pipe(Effect.exit);
          expect(Exit.isFailure(blocked)).toBe(true);
          expect(switched).toBe(false);
        }),
      );
      yield* guard.change(
        Effect.sync(() => {
          switched = true;
        }),
      );
      expect(switched).toBe(true);
      const late = yield* guard.withSession(Effect.void).pipe(Effect.scoped, Effect.exit);
      expect(Exit.isFailure(late)).toBe(true);
    }).pipe(Effect.scoped),
);

it.effect("allows sessions again after a failed settings switch", () =>
  Effect.gen(function* () {
    const guard = yield* makeRuntimeChangeGuard();
    yield* guard.change(Effect.fail("settings changed")).pipe(Effect.exit);
    yield* guard.withSession(Effect.void).pipe(Effect.scoped);
    expect(yield* guard.change(Effect.succeed("switched"))).toBe("switched");
  }).pipe(Effect.scoped),
);

it.effect("rejects a concurrent session acquisition while settings migration is in progress", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const guard = yield* makeRuntimeChangeGuard();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const change = yield* guard
        .change(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      expect(
        Exit.isFailure(yield* guard.withSession(Effect.void).pipe(Effect.scoped, Effect.exit)),
      ).toBe(true);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(change);
    }),
  ),
);

it.effect(
  "invalidates retired guards and waits for a settings switch before replacing the instance",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* Scope.make();
        const guard = yield* makeRuntimeChangeGuard().pipe(Scope.provide(owner));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const closeStarted = yield* Deferred.make<void>();
        let replaced = false;
        const change = yield* guard
          .change(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        const replacement = yield* Deferred.succeed(closeStarted, undefined).pipe(
          Effect.andThen(Scope.close(owner, Exit.void)),
          Effect.andThen(
            Effect.sync(() => {
              replaced = true;
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(closeStarted);
        expect(replaced).toBe(false);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(change);
        yield* Fiber.join(replacement);
        expect(replaced).toBe(true);
        expect(Exit.isFailure(yield* guard.change(Effect.void).pipe(Effect.exit))).toBe(true);
        expect(
          Exit.isFailure(yield* guard.withSession(Effect.void).pipe(Effect.scoped, Effect.exit)),
        ).toBe(true);
      }),
    ),
);
