import { useAtomValue } from "@effect/atom-react";
import {
  createTeamHostAdminController,
  createTeamHostAdminEnvironmentAccess,
  createTeamHostRelayAdmin,
  createTeamHostTrustedAdmin,
  teamHostAdminSessionAtom,
} from "@t3tools/client-runtime/relay/team-host-admin";
import { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { Atom } from "effect/reactivity";
import type { ComponentProps } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { runtime } from "../../../lib/runtime";
import { useEnvironments } from "../../../state/environments";
import { environmentSession } from "../../../state/session";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { fetchWsConnect } from "../../cloud/wsConnectFetch";
import { TeamHostAdminPanel } from "./TeamHostAdminPanel";

const relayOrigin = resolveCloudPublicConfig().wsConnect?.url;
const access = createTeamHostAdminEnvironmentAccess(
  connectionAtomRuntime,
  environmentSession,
  relayOrigin ?? "",
);
const accessByHosts = Atom.family((key: string) =>
  Atom.make((get) =>
    key === "" ? [] : key.split("\n").map((id) => get(access(EnvironmentId.make(id)))),
  ),
);
const relay = relayOrigin
  ? createTeamHostRelayAdmin(relayOrigin, fetchWsConnect, (effect) => runtime.runPromise(effect))
  : null;

const controllerAtom = Atom.make((get) => {
  const session = get(teamHostAdminSessionAtom);
  return session && relay
    ? createTeamHostAdminController({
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
      })
    : null;
}).pipe(Atom.keepAlive);

export function TeamHostManagement({
  users,
  onLoadUsers,
}: {
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly onLoadUsers: () => void;
}) {
  const controller = useAtomValue(controllerAtom);
  return controller ? (
    <ConnectedHostManagement controller={controller} users={users} onLoadUsers={onLoadUsers} />
  ) : null;
}

function ConnectedHostManagement(
  props: Pick<ComponentProps<typeof TeamHostAdminPanel>, "controller" | "users" | "onLoadUsers">,
) {
  const { environments } = useEnvironments();
  const states = useAtomValue(
    accessByHosts(environments.map(({ environmentId }) => environmentId).join("\n")),
  );
  const hosts = new Map(
    environments.flatMap(({ environmentId, label }, index) => {
      const permissions = states[index];
      return permissions ? [[environmentId, { label, ...permissions }] as const] : [];
    }),
  );
  return <TeamHostAdminPanel {...props} hosts={hosts} />;
}
