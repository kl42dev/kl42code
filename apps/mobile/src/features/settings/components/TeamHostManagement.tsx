import { useAtomValue } from "@effect/atom-react";
import { wsConnectAccountAtom, wsConnectOriginAtom } from "@t3tools/client-runtime/relay";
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

const confirmedInstallationAdminAtom = Atom.map(
  wsConnectAccountAtom,
  ({ account }) => account?.role === "admin",
);

const controllerAtom = Atom.make((get) => {
  const origin = get(wsConnectOriginAtom);
  const session = get(teamHostScopeSessionAtom);
  if (!origin?.startsWith("https:") || session?.registryOrigin !== origin) return null;
  const relay = createTeamHostRelayAdmin(origin, fetchWsConnect, (effect) =>
    runtime.runPromise(effect),
  );
  const access = createTeamHostAdminEnvironmentAccess(
    connectionAtomRuntime,
    environmentSession,
    origin,
  );
  return {
    managementAccess: connectionAtomRuntime.atom((get) =>
      probeTeamHostManagementAccess(relay, session, get(confirmedInstallationAdminAtom)),
    ),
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
  controller,
  managementAccess,
  accessByHosts,
  ...props
}: Pick<ComponentProps<typeof TeamHostAdminPanel>, "users" | "onLoadUsers"> &
  NonNullable<Atom.Type<typeof controllerAtom>>) {
  const { environments } = useEnvironments();
  const states = useAtomValue(
    accessByHosts(environments.map(({ environmentId }) => environmentId).join("\n")),
  );
  const isInstallationAdmin = useAtomValue(confirmedInstallationAdminAtom);
  const accessState = AsyncResult.getOrElse(useAtomValue(managementAccess), () => {
    const { multiTeamSupported, teams } = controller.getSnapshot();
    return {
      multiTeamSupported,
      isTeamAdmin: teams?.some(({ role }) => role === "admin") ?? false,
    };
  });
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
  return <TeamHostAdminPanel {...props} controller={controller} hosts={hosts} />;
}
