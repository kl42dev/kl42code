import { useAtomValue } from "@effect/atom-react";
import { wsConnectOriginAtom } from "@t3tools/client-runtime/relay";
import {
  canShowTeamHostManagement,
  createTeamHostAdminController,
  createTeamHostAdminEnvironmentAccess,
  createTeamHostRelayAdmin,
  createTeamHostTrustedAdmin,
  probeTeamHostManagementAccess,
  teamHostScopeSessionAtom,
} from "@t3tools/client-runtime/relay/team-host-admin";
import { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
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
  const managementAccess = connectionAtomRuntime.atom(
    probeTeamHostManagementAccess(relay, session, account.role === "admin"),
  );
  return {
    isInstallationAdmin: account.role === "admin",
    managementAccess,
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
  managementAccess,
  accessByHosts,
  ...props
}: Pick<ComponentProps<typeof TeamHostAdminPanel>, "users" | "onLoadUsers"> &
  NonNullable<Atom.Type<typeof controllerAtom>>) {
  const { environments } = useEnvironments();
  const states = useAtomValue(
    accessByHosts(environments.map(({ environmentId }) => environmentId).join("\n")),
  );
  const accessState = AsyncResult.getOrElse(useAtomValue(managementAccess), () => ({
    multiTeamSupported: false,
    isTeamAdmin: false,
  }));
  const hosts = new Map(
    environments.flatMap(({ environmentId, label }, index) => {
      const permissions = states[index];
      return permissions ? [[environmentId, { label, ...permissions }] as const] : [];
    }),
  );
  const hasLinkCapableHost = [...hosts.values()].some((host) => host.supportsLinkApproval === true);
  if (
    !canShowTeamHostManagement({
      isInstallationAdmin,
      multiTeamSupported: accessState.multiTeamSupported,
      isTeamAdmin: accessState.isTeamAdmin,
      hasLinkCapableHost,
    })
  ) {
    return null;
  }
  return <TeamHostAdminPanel {...props} hosts={hosts} />;
}
