import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { wsConnectAddressAtom } from "../relay/wsConnectAddress.ts";
import type { WsConnectRelayData } from "../relay/wsConnectRelayStore.ts";
import { wsConnectAccountAtom, wsConnectOriginAtom } from "../relay/wsConnectSession.ts";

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
  /** Without a session: whether a saved one may still be confirmed. */
  readonly restoring: () => boolean;
  /** Checks the saved session again when its last check failed. Does nothing otherwise. */
  readonly retryRestore?: Effect.Effect<void>;
  readonly fetch?: typeof globalThis.fetch;
}>("@t3tools/client-runtime/connection/teamHostPlatform", {
  defaultValue: () => ({
    currentOrigin: () => null,
    originChanges: Stream.empty,
    currentSession: () => null,
    sessionChanges: Stream.empty,
    restoring: () => false,
  }),
}) {}

export function teamHostPlatformFromAccount(
  registry: AtomRegistry.AtomRegistry,
  fetch: typeof globalThis.fetch,
  /** Checks the Connect session this app saved, or null where none is, such as a browser page. */
  refreshSavedSession: (() => Promise<void>) | null,
): typeof TeamHostPlatform.Service {
  const currentOrigin = () => registry.get(wsConnectOriginAtom);
  // The address is known a moment before the restore starts, which must not look signed out.
  let restoreStarted = refreshSavedSession === null;
  registry.subscribe(wsConnectAccountAtom, ({ restoreStatus, account }) => {
    if (restoreStatus !== null || account !== null) restoreStarted = true;
  });
  const restoreFailed = () => {
    const { restoreStatus, storageIssue } = registry.get(wsConnectAccountAtom);
    return restoreStatus === "failed" || storageIssue === "readFailed";
  };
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
    sessionChanges: Stream.mergeAll<unknown, never, never>(
      [
        AtomRegistry.toStream(registry, managedRelaySessionAtom),
        AtomRegistry.toStream(registry, wsConnectAccountAtom),
        AtomRegistry.toStream(registry, wsConnectAddressAtom),
      ],
      { concurrency: "unbounded" },
    ),
    restoring: () => {
      if (registry.get(wsConnectAddressAtom) === null) return true;
      if (currentOrigin() === null) {
        restoreStarted = true;
        return false;
      }
      return (
        !restoreStarted ||
        registry.get(wsConnectAccountAtom).restoreStatus !== null ||
        restoreFailed()
      );
    },
    retryRestore: Effect.promise(async () => {
      if (restoreFailed()) await refreshSavedSession?.();
    }),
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
