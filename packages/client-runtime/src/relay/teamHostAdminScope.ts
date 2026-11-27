import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  managedRelaySessionAtom,
  type ManagedRelaySession,
  type WsConnectSessionExpiry,
} from "./managedRelayState.ts";
import { wsConnectAccountAtom, wsConnectInstallationAdminAtom } from "./wsConnectSession.ts";

type WsConnectSession = Extract<ManagedRelaySession, { readonly kind: "ws-connect" }>;

export const teamHostScopeSessionAtom = Atom.make((get) => {
  const session = get(managedRelaySessionAtom);
  const { account } = get(wsConnectAccountAtom);
  if (session?.kind !== "ws-connect" || session.accountId !== account?.userId) return null;
  const previous = Option.getOrNull(get.self<WsConnectSession | null>());
  // A verified role change updates registry permissions without replacing the Team Host credential.
  if (
    session.registryLifetime !== undefined &&
    previous?.registryLifetime === session.registryLifetime &&
    previous.readAccessToken === session.readAccessToken
  ) {
    return previous;
  }
  return session;
}).pipe(Atom.keepAlive);

const teamHostAdminSessionAtom = Atom.make((get) =>
  get(wsConnectInstallationAdminAtom) ? get(teamHostScopeSessionAtom) : null,
);

export function readTeamHostAdminSession(registry: AtomRegistry.AtomRegistry) {
  return registry.get(teamHostAdminSessionAtom);
}

export function readTeamHostScopeSession(registry: AtomRegistry.AtomRegistry) {
  return registry.get(teamHostScopeSessionAtom);
}

export class TeamHostAdminScopeError extends Schema.TaggedError<TeamHostAdminScopeError>()(
  "TeamHostAdminScopeError",
  { reason: Schema.Literals(["scopeChanged", "sessionExpired"]) },
) {}

export function createTeamHostAdminScope(
  registry: AtomRegistry.AtomRegistry,
  session: WsConnectSession,
  isCurrentHost: () => boolean = () => true,
  options?: { readonly requireInstallationAdmin?: boolean },
) {
  const requireInstallationAdmin = options?.requireInstallationAdmin ?? true;
  const readCurrentSession = () =>
    requireInstallationAdmin
      ? readTeamHostAdminSession(registry)
      : readTeamHostScopeSession(registry);
  const assertCurrent = () => {
    if (readCurrentSession() !== session || !isCurrentHost()) {
      throw new TeamHostAdminScopeError({ reason: "scopeChanged" });
    }
  };

  async function run<A>(request: () => Promise<A>): Promise<A> {
    assertCurrent();
    let failed = false;
    try {
      return await request();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!failed) assertCurrent();
    }
  }

  return {
    assertCurrent,
    run,
    relay: <A>(
      request: (headers: { readonly authorization: string }) => Promise<A>,
      isUnauthorized?: (error: unknown) => boolean,
      onExpired?: (expiry: WsConnectSessionExpiry) => void,
    ) =>
      run(async () => {
        const token = await Effect.runPromise(session.readAccessToken());
        assertCurrent();
        if (!token) throw new TeamHostAdminScopeError({ reason: "sessionExpired" });
        try {
          return await request({ authorization: `Bearer ${token}` });
        } catch (error) {
          if (isUnauthorized?.(error)) {
            if (onExpired && readCurrentSession() === session)
              session.onUnauthorized(token, onExpired);
            else session.onUnauthorized(token);
          }
          throw error;
        }
      }),
  };
}
