import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { TeamHostConnection } from "@t3tools/client-runtime/connection";
import { createTeamHostSettings } from "@t3tools/client-runtime/relay/team-host-settings";
import type { Atom } from "effect/reactivity";
import { useContext, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { TeamHostRows } from "./TeamHostRows";
import { TeamHostWorkspace } from "./TeamHostWorkspace";

const teamHosts = createTeamHostSettings(connectionAtomRuntime, "web");

export function TeamHostMemberPanel() {
  const directory = useAtomValue(teamHosts.view);
  return directory ? <TeamHostDirectory key={directory.generation} directory={directory} /> : null;
}

type Directory = NonNullable<Atom.Type<typeof teamHosts.view>>;

function TeamHostDirectory({ directory }: { readonly directory: Directory }) {
  const registry = useContext(RegistryContext);
  const [selected, setSelected] = useState<TeamHostConnection | null>(null);
  const rowFor = (key: string) => directory.rows.find((row) => row.key === key);
  const selectedRow = selected ? directory.rows.find((row) => row.handle === selected) : null;
  const workspace = selectedRow && teamHosts.workspace(registry, selectedRow);
  return workspace ? (
    <TeamHostWorkspace key={workspace.key} workspace={workspace} close={() => setSelected(null)} />
  ) : (
    <TeamHostRows
      view={{
        ...directory,
        refresh: () => teamHosts.refresh(registry),
        connect: (key) => {
          const row = rowFor(key);
          if (row) void teamHosts.connect(registry, row.target);
        },
        connectAll: () => void teamHosts.connectAll(registry),
        disconnect: (key) => {
          const row = rowFor(key);
          if (row?.handle) void teamHosts.disconnect(registry, row.handle);
        },
        open: (key) => setSelected(rowFor(key)?.handle ?? null),
      }}
    />
  );
}
