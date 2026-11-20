import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";

export interface TeamHostAccountSession {
  readonly generation: object;
  readonly accountId: string;
  readonly readAccessToken: () => Effect.Effect<string | null>;
  readonly onUnauthorized?: (token: string) => void;
}

export class TeamHostPlatform extends Context.Reference<{
  readonly origin: string | null;
  readonly currentSession: () => TeamHostAccountSession | null;
  readonly sessionChanges: Stream.Stream<unknown>;
  readonly fetch?: typeof globalThis.fetch;
}>("@t3tools/client-runtime/connection/teamHostPlatform", {
  defaultValue: () => ({
    origin: null,
    currentSession: () => null,
    sessionChanges: Stream.empty,
  }),
}) {}

function isLocalAccount(session: unknown): session is Omit<TeamHostAccountSession, "generation"> & {
  readonly kind: "ws-connect";
} {
  return (
    typeof session === "object" &&
    session !== null &&
    "kind" in session &&
    session.kind === "ws-connect" &&
    "accountId" in session &&
    typeof session.accountId === "string" &&
    "readAccessToken" in session &&
    typeof session.readAccessToken === "function" &&
    (!("onUnauthorized" in session) || typeof session.onUnauthorized === "function")
  );
}

export function teamHostPlatformFromAccount(
  config: unknown,
  registry: AtomRegistry.AtomRegistry,
  fetch: typeof globalThis.fetch,
): typeof TeamHostPlatform.Service {
  const wsConnect =
    config !== null && typeof config === "object" && "wsConnect" in config
      ? config.wsConnect
      : null;
  const origin =
    wsConnect !== null &&
    typeof wsConnect === "object" &&
    "url" in wsConnect &&
    typeof wsConnect.url === "string"
      ? wsConnect.url
      : null;
  return {
    origin,
    currentSession: () => {
      const session: unknown = registry.get(managedRelaySessionAtom);
      if (!isLocalAccount(session)) return null;
      return {
        generation: session,
        accountId: session.accountId,
        readAccessToken: session.readAccessToken,
        ...(session.onUnauthorized === undefined ? {} : { onUnauthorized: session.onUnauthorized }),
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
