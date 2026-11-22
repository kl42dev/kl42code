import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { wsConnectOriginAtom } from "@t3tools/client-runtime/relay";

import * as Dpop from "../features/cloud/dpop";
import * as ManagedRelayLayer from "../features/cloud/managedRelayLayer";
import { isWsConnectAvailable, resolveCloudPublicConfig } from "../features/cloud/publicConfig";
import { fetchWsConnect } from "../features/cloud/wsConnectFetch";
import * as Tracing from "../features/observability/tracing";
import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { appAtomRegistry } from "../state/atom-registry";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const layerHttpClient = layerRemoteHttpClient(fetch);
const cloudConfig = resolveCloudPublicConfig();
const layerManagedRelay = isWsConnectAvailable()
  ? ManagedRelayLayer.layerRegistryOnly(() => appAtomRegistry.get(wsConnectOriginAtom)).pipe(
      Layer.provide(layerRemoteHttpClient(fetchWsConnect)),
    )
  : ManagedRelayLayer.layer(cloudConfig.relay.url ?? "http://relay.invalid");

const layerRuntime = Layer.merge(layerManagedRelay, NativeWebSocket.layer).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Tracing.layer.pipe(Layer.provide(layerHttpClient))),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(Layer.effectDiscard(Effect.promise(whenProtectedDataAvailable))),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<typeof layerRuntime>,
  Layer.Error<typeof layerRuntime>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<typeof layerRuntime>,
  Layer.Error<typeof layerRuntime>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
