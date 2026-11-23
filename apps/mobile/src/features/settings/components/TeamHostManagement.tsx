import { useAtomValue } from "@effect/atom-react";
import { wsConnectOriginAtom } from "@t3tools/client-runtime/relay";
import {
  createTeamHostAdminController,
  createTeamHostAdminEnvironmentAccess,
  createTeamHostRelayAdmin,
  createTeamHostTrustedAdmin,
  teamHostScopeSessionAtom,
} from "@t3tools/client-runtime/relay/team-host-admin";
import { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ComponentProps } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { runtime } from "../../../lib/runtime";
import { useEnvironments } from "../../../state/environments";
import { environmentSession } from "../../../state/session";
import { fetchWsConnect } from "../../cloud/wsConnectFetch";
import { TeamHostAdminPanel } from "./TeamHostAdminPanel";

const controllerAtom = Atom.make((get) => {
  const origin = get(wsConnectOriginAtom);
  const scopeSession = get(teamHostScopeSessionAtom);
  if (!origin?.startsWith("https:") || scopeSession?.session.registryOrigin !== origin) return null;
  const { session, account } = scopeSession;
  const relay = createTeamHostRelayAdmin(origin, fetchWsConnect, (effect) =>
    runtime.runPromise(effect),
  );
  const access = createTeamHostAdminEnvironmentAccess(
    connectionAtomRuntime,
    environmentSession,
    origin,
  );
  const hasTeamAdminRole = connectionAtomRuntime.atom(
    account.role === "admin"
      ? Effect.succeed(true)
      : Effect.gen(function* () {
          const capabilities = yield* Effect.promise(() =>
            relay.capabilities ? relay.capabilities() : Promise.resolve({}),
          ).pipe(Effect.orElseSucceed(() => ({}) as const));
          if (!("teamHostLinksV1" in capabilities) || capabilities.teamHostLinksV1 !== true) {
            return false;
          }
          const token = yield* session.readAccessToken();
          if (!token || !relay.listMyTeams) return false;
          const teams = yield* Effect.tryPromise({
            try: () => relay.listMyTeams!({ authorization: `Bearer ${token}` }),
            catch: (error) => {
              if (relay.isUnauthorized(error)) session.onUnauthorized(token);
              return error;
            },
          }).pipe(Effect.orElseSucceed(() => []));
          return teams.some((team) => team.archivedAt === null && team.role === "admin");
        }),
  );
  return {
    isInstallationAdmin: account.role === "admin",
    hasTeamAdminRole,
    accessByHosts: Atom.family((key: string) =>
      Atom.make((get) =>
        key === "" ? [] : key.split("\n").map((id) => get(access(EnvironmentId.make(id)))),
      ),
    ),
    controller: createTeamHostAdminController({
      registry: get.registry,
      session,
      relay,
      host: (environmentId) =>
        createTeamHostTrustedAdmin({
          runtime: connectionAtomRuntime,
          registry: get.registry,
          environmentId,
          access,
          fetch: fetchWsConnect,
        }),
    }),
  };
}).pipe(Atom.keepAlive);

export function TeamHostManagement({
  users,
  onLoadUsers,
}: {
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly onLoadUsers: () => void;
}) {
  const management = useAtomValue(controllerAtom);
  return management ? (
    <ConnectedHostManagement {...management} users={users} onLoadUsers={onLoadUsers} />
  ) : null;
}

function ConnectedHostManagement({
  isInstallationAdmin,
  hasTeamAdminRole,
  accessByHosts,
  ...props
}: Pick<ComponentProps<typeof TeamHostAdminPanel>, "users" | "onLoadUsers"> &
  NonNullable<Atom.Type<typeof controllerAtom>>) {
  const { environments } = useEnvironments();
  const states = useAtomValue(
    accessByHosts(environments.map(({ environmentId }) => environmentId).join("\n")),
  );
  const isTeamAdmin = AsyncResult.getOrElse(useAtomValue(hasTeamAdminRole), () => false);
  const hosts = new Map(
    environments.flatMap(({ environmentId, label }, index) => {
      const permissions = states[index];
      return permissions ? [[environmentId, { label, ...permissions }] as const] : [];
    }),
  );
  if (!isInstallationAdmin && !isTeamAdmin && hosts.size === 0) return null;
  return <TeamHostAdminPanel {...props} hosts={hosts} />;
}
