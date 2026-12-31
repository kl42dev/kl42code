import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext } from "react";

import { teamHosts } from "../../../connection/teamHosts";
import { TeamHostRows } from "./TeamHostRows";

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
