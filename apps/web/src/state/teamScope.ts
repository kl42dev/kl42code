import { useAtomValue } from "@effect/atom-react";
import {
  createTeamScopesAtom,
  resolveTeamScope,
  type TeamScope,
} from "@t3tools/client-runtime/state/team-scope";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useUiStateStore } from "../uiStateStore";

export const teamScopesAtom = createTeamScopesAtom(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);

/** The environments the sidebar covers now, for everything that offers projects or machines. */
export function useTeamScope(): TeamScope {
  const scopes = useAtomValue(teamScopesAtom);
  const savedTeamId = useUiStateStore((store) => store.sidebarTeamId);
  return resolveTeamScope(scopes, savedTeamId);
}

export function readTeamScope(): TeamScope {
  return resolveTeamScope(
    appAtomRegistry.get(teamScopesAtom),
    useUiStateStore.getState().sidebarTeamId,
  );
}
