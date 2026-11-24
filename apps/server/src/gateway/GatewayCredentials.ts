import { GatewayConfigurationError, type GatewayMutation, GatewayPreset } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { GatewayRoute } from "./catalog.ts";

const gatewayCredentialSlot = (vendor: GatewayPreset): GatewayRoute["credentialSlot"] =>
  `model-gateway-${vendor}`;
type KeyMutation = Extract<GatewayMutation, { operation: "replaceVendorKey" | "clearVendorKey" }>;
type KeyWrite =
  | KeyMutation
  | {
      readonly operation: "setInitialKey";
      readonly vendor: GatewayPreset;
      readonly key: Redacted.Redacted<string>;
    };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class GatewayCredentials extends Context.Service<
  GatewayCredentials,
  {
    readonly subscribeChanges: Effect.Effect<Stream.Stream<GatewayPreset>, never, Scope.Scope>;
    readonly isConfigured: (vendor: GatewayPreset) => Effect.Effect<boolean>;
    readonly configuredVendors: () => Effect.Effect<readonly GatewayPreset[]>;
    readonly readForRequest: (
      vendor: GatewayPreset,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined>;
    readonly update: (
      mutation: KeyMutation,
      revokeVendor: Effect.Effect<void>,
    ) => Effect.Effect<void, GatewayConfigurationError>;
    readonly setInitialKey: <A, E, R>(
      vendor: GatewayPreset,
      key: Redacted.Redacted<string>,
      commit: Effect.Effect<A, E, R>,
      revokeVendor: Effect.Effect<void>,
    ) => Effect.Effect<A, E | GatewayConfigurationError, R>;
  }
>()("t3/gateway/GatewayCredentials") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  // One vendor's slow key write must not stall the other vendor's running turns.
  const generations = {
    kimi: yield* Semaphore.make(1),
    glm: yield* Semaphore.make(1),
  } satisfies Record<GatewayPreset, Semaphore.Semaphore>;
  const unavailable = new Set<GatewayPreset>();
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<GatewayPreset>(), PubSub.shutdown);
  const vendorChanged = (vendor: GatewayPreset) =>
    PubSub.publish(changes, vendor).pipe(Effect.asVoid);
  const subscribeChanges = PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription));

  const isConfigured = Effect.fn("GatewayCredentials.isConfigured")(
    function* (vendor: GatewayPreset) {
      if (unavailable.has(vendor) || store.has === undefined) return false;
      return yield* store
        .has(gatewayCredentialSlot(vendor))
        .pipe(Effect.orElseSucceed(() => false));
    },
    (effect, vendor) => generations[vendor].withPermit(effect),
  );

  const readForRequest = Effect.fn("GatewayCredentials.readForRequest")(
    function* (vendor: GatewayPreset) {
      if (unavailable.has(vendor)) return undefined;
      const stored = yield* store
        .get(gatewayCredentialSlot(vendor))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      return Option.isSome(stored) && stored.value.byteLength > 0
        ? Redacted.make(decoder.decode(stored.value))
        : undefined;
    },
    (effect, vendor) => generations[vendor].withPermit(effect),
  );

  // The public mutations already own the spans for this transaction.
  const writeKey = Effect.fnUntraced(
    function* <A, E, R>(
      mutation: KeyWrite,
      commit: Effect.Effect<A, E, R>,
      revokeVendor: Effect.Effect<void>,
    ) {
      const { vendor } = mutation;
      const slot = gatewayCredentialSlot(vendor);
      const previous = yield* store
        .get(slot)
        .pipe(
          Effect.mapError(
            () => new GatewayConfigurationError({ reason: "credential-store-unavailable" }),
          ),
        );
      if (
        mutation.operation === "setInitialKey" &&
        Option.isSome(previous) &&
        previous.value.byteLength > 0
      ) {
        return yield* new GatewayConfigurationError({ reason: "key-already-configured" });
      }
      const clearing = mutation.operation === "clearVendorKey";
      const write = clearing
        ? store.remove(slot)
        : store.set(slot, encoder.encode(Redacted.value(mutation.key)));
      const result = yield* Effect.exit(
        write.pipe(
          Effect.mapError(
            () => new GatewayConfigurationError({ reason: "credential-write-failed" }),
          ),
          Effect.andThen(commit),
        ),
      );
      if (Exit.isFailure(result)) {
        const rollback = yield* Effect.exit(
          Option.isSome(previous) ? store.set(slot, previous.value) : store.remove(slot),
        );
        if (Exit.isFailure(rollback)) {
          unavailable.add(vendor);
          yield* revokeVendor;
          yield* vendorChanged(vendor);
          return yield* new GatewayConfigurationError({ reason: "credential-store-unavailable" });
        }
        return yield* Effect.failCause(result.cause);
      }
      unavailable.delete(vendor);
      if (clearing) yield* revokeVendor;
      yield* vendorChanged(vendor);
      return result.value;
    },
    Effect.uninterruptible,
    (effect, mutation) => generations[mutation.vendor].withPermit(effect),
  );

  return GatewayCredentials.of({
    isConfigured,
    configuredVendors: Effect.fn("GatewayCredentials.configuredVendors")(() =>
      Effect.filter(GatewayPreset.literals, isConfigured, { concurrency: "unbounded" }),
    ),
    readForRequest,
    update: Effect.fn("GatewayCredentials.update")(
      (mutation: KeyMutation, revokeVendor: Effect.Effect<void>) =>
        writeKey(mutation, Effect.void, revokeVendor),
    ),
    setInitialKey: Effect.fn("GatewayCredentials.setInitialKey")(
      <A, E, R>(
        vendor: GatewayPreset,
        key: Redacted.Redacted<string>,
        commit: Effect.Effect<A, E, R>,
        revokeVendor: Effect.Effect<void>,
      ) => writeKey({ operation: "setInitialKey", vendor, key }, commit, revokeVendor),
    ),
    subscribeChanges,
  });
});

export const layer = Layer.effect(GatewayCredentials, make);
