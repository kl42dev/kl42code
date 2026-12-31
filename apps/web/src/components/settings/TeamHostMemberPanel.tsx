import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createTeamHostSettings } from "@t3tools/client-runtime/relay/team-host-settings";
import { useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { TeamHostRows } from "./TeamHostRows";

const teamHosts = createTeamHostSettings(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

export function TeamHostMemberPanel() {
  const registry = useContext(RegistryContext);
  const directory = useAtomValue(teamHosts.view);
  return directory ? (
    <TeamHostRows
      view={{
        ...directory,
        refresh: () => teamHosts.refresh(registry),
        connect: (key) => void teamHosts.connect(registry, key),
        connectAll: () => void teamHosts.connectAll(registry),
        disconnect: (key) => void teamHosts.disconnect(registry, key),
      }}
    />
  ) : null;
}
