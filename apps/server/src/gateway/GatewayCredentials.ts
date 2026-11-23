import {
  GatewayConfigurationError,
  type GatewayMutation,
  type GatewayPreset,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { GatewayRoute } from "./catalog.ts";

const slotFor = (vendor: GatewayPreset): GatewayRoute["credentialSlot"] =>
  `model-gateway-${vendor}`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class GatewayCredentials extends Context.Service<
  GatewayCredentials,
  {
    readonly readForRequest: (
      vendor: GatewayPreset,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined>;
    readonly update: (
      mutation: GatewayMutation,
      revokeVendor: Effect.Effect<void>,
    ) => Effect.Effect<void, GatewayConfigurationError>;
  }
>()("t3/gateway/GatewayCredentials") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const generation = yield* Semaphore.make(1);
  const unavailable = new Set<GatewayPreset>();

  const readForRequest = Effect.fn("GatewayCredentials.readForRequest")(function* (
    vendor: GatewayPreset,
  ) {
    if (unavailable.has(vendor)) return undefined;
    const stored = yield* store
      .get(slotFor(vendor))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(stored) && stored.value.byteLength > 0
      ? Redacted.make(decoder.decode(stored.value))
      : undefined;
  }, generation.withPermit);

  const update = Effect.fn("GatewayCredentials.update")(
    function* (mutation: GatewayMutation, revokeVendor: Effect.Effect<void>) {
      const { vendor } = mutation;
      const slot = slotFor(vendor);
      const previous = yield* store
        .get(slot)
        .pipe(
          Effect.mapError(
            () => new GatewayConfigurationError({ reason: "credential-store-unavailable" }),
          ),
        );
      const write =
        mutation.operation === "replaceVendorKey"
          ? store.set(slot, encoder.encode(Redacted.value(mutation.key)))
          : store.remove(slot);
      yield* write.pipe(
        Effect.catch(() =>
          (Option.isSome(previous) ? store.set(slot, previous.value) : store.remove(slot)).pipe(
            Effect.matchEffect({
              onSuccess: () =>
                Effect.fail(new GatewayConfigurationError({ reason: "credential-write-failed" })),
              onFailure: () =>
                Effect.sync(() => unavailable.add(vendor)).pipe(
                  Effect.andThen(revokeVendor),
                  Effect.andThen(
                    new GatewayConfigurationError({ reason: "credential-store-unavailable" }),
                  ),
                ),
            }),
          ),
        ),
      );
      unavailable.delete(vendor);
      if (mutation.operation === "clearVendorKey") yield* revokeVendor;
    },
    Effect.uninterruptible,
    generation.withPermit,
  );

  return GatewayCredentials.of({ readForRequest, update });
});

export const layer = Layer.effect(GatewayCredentials, make);
