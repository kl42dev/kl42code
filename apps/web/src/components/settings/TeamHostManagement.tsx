import { useAtomValue } from "@effect/atom-react";
import {
  createTeamHostAdminController,
  createTeamHostAdminEnvironmentAccess,
  createTeamHostRelayAdmin,
  createTeamHostTrustedAdmin,
  teamHostAdminSessionAtom,
} from "@t3tools/client-runtime/relay/team-host-admin";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { Atom } from "effect/reactivity";
import type { ComponentProps } from "react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { connectionAtomRuntime } from "../../connection/runtime";
import { runtime } from "../../lib/runtime";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { TeamHostAdminPanel } from "./TeamHostAdminPanel";

const relayOrigin = resolveCloudPublicConfig().wsConnect?.url;
const fetchTeamHost: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
const access = createTeamHostAdminEnvironmentAccess(
  connectionAtomRuntime,
  environmentSession,
  relayOrigin ?? "",
);
const accessByHosts = environmentAtomList("team-host-admin:environments", access);
const relay = relayOrigin
  ? createTeamHostRelayAdmin(relayOrigin, fetchTeamHost, (effect) => runtime.runPromise(effect))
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
            fetch: fetchTeamHost,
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
    accessByHosts(environmentIdsKey(environments.map(({ environmentId }) => environmentId))),
  );
  const hosts = new Map(
    environments.flatMap(({ environmentId, label }, index) => {
      const permissions = states[index];
      return permissions ? [[environmentId, { label, ...permissions }] as const] : [];
    }),
  );
  return <TeamHostAdminPanel {...props} hosts={hosts} />;
}
