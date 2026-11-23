import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";

const stored = new Map<string, Uint8Array>();
const memoryStore = Layer.mock(ServerSecretStore.ServerSecretStore, {
  has: (slot) => Effect.sync(() => stored.has(slot)),
  get: (slot) => Effect.sync(() => Option.fromNullishOr(stored.get(slot))),
  set: (slot, bytes) => Effect.sync(() => void stored.set(slot, bytes)),
  remove: (slot) => Effect.sync(() => void stored.delete(slot)),
});

it.effect("keeps one vendor's requests running while another vendor's first key commits", () =>
  Effect.gen(function* () {
    stored.clear();
    const credentials = yield* GatewayCredentials.GatewayCredentials;
    const committing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const setup = yield* Effect.forkChild(
      credentials.setInitialKey(
        "glm",
        Redacted.make("glm-fixture"),
        Deferred.succeed(committing, undefined).pipe(Effect.andThen(Deferred.await(release))),
        Effect.void,
      ),
    );
    yield* Deferred.await(committing);

    // The write is uninterruptible, so a failed assertion must still let it finish.
    const otherVendorAnswered = yield* Effect.gen(function* () {
      const otherVendor = yield* Effect.forkChild(
        credentials.readForRequest("kimi").pipe(Effect.timeoutOption("1 second")),
      );
      yield* TestClock.adjust("1 second");
      return Option.isSome(yield* Fiber.join(otherVendor));
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(setup);

    expect(otherVendorAnswered).toBe(true);
    expect(yield* credentials.isConfigured("glm")).toBe(true);
  }).pipe(Effect.provide(GatewayCredentials.layer.pipe(Layer.provide(memoryStore)))),
);
