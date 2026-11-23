import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import type { WsConnectRelayData } from "../relay/wsConnectRelayStore.ts";
import { wsConnectOriginAtom } from "../relay/wsConnectSession.ts";

export interface TeamHostAccountSession {
  readonly generation: object;
  readonly accountId: string;
  readonly readAccessToken: () => Effect.Effect<string | null>;
  readonly relayData?: WsConnectRelayData;
  readonly onUnauthorized?: (token: string) => void;
}

export class TeamHostPlatform extends Context.Reference<{
  readonly currentOrigin: () => string | null;
  readonly originChanges: Stream.Stream<unknown>;
  readonly currentSession: () => TeamHostAccountSession | null;
  readonly sessionChanges: Stream.Stream<unknown>;
  readonly fetch?: typeof globalThis.fetch;
}>("@t3tools/client-runtime/connection/teamHostPlatform", {
  defaultValue: () => ({
    currentOrigin: () => null,
    originChanges: Stream.empty,
    currentSession: () => null,
    sessionChanges: Stream.empty,
  }),
}) {}

export function teamHostPlatformFromAccount(
  registry: AtomRegistry.AtomRegistry,
  fetch: typeof globalThis.fetch,
): typeof TeamHostPlatform.Service {
  const currentOrigin = () => registry.get(wsConnectOriginAtom);
  return {
    currentOrigin,
    originChanges: AtomRegistry.toStream(registry, wsConnectOriginAtom),
    currentSession: () => {
      const session = registry.get(managedRelaySessionAtom);
      if (session?.kind !== "ws-connect" || session.registryOrigin !== currentOrigin()) return null;
      return {
        generation: session,
        accountId: session.accountId,
        readAccessToken: session.readAccessToken,
        ...(session.relayData ? { relayData: session.relayData } : {}),
        onUnauthorized: session.onUnauthorized,
      };
    },
    sessionChanges: AtomRegistry.toStream(registry, managedRelaySessionAtom),
    fetch,
  };
}

export function withTeamHostHttp<A, E, R>(request: Effect.Effect<A, E, R>, init?: RequestInit) {
  const { headers: _headers, ...options } = init ?? {};
  return Effect.flatMap(TeamHostPlatform, (platform) =>
    request.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        ...options,
        // Manual mode refuses the redirect and lets callers distinguish it from a network failure.
        credentials: "omit",
        redirect: "manual",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      (effect) =>
        platform.fetch === undefined
          ? effect
          : Effect.provideService(effect, FetchHttpClient.Fetch, platform.fetch),
    ),
  );
}
