import { inTeamScope, type TeamScope } from "@t3tools/client-runtime/state/team-scope";

import { useEnvironments } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarEnvironmentId, sidebarEnvironmentChoices } from "./environmentScope";

/** The machines of the scope that the sidebar can be filtered to, and the saved choice while it is among them. */
export function useSidebarEnvironmentFilter(scope: TeamScope) {
  const { environments } = useEnvironments();
  const savedEnvironmentId = useUiStateStore((store) => store.sidebarEnvironmentId);
  const environmentChoices = sidebarEnvironmentChoices(inTeamScope(scope, environments));
  const chosenEnvironmentId = resolveSidebarEnvironmentId(savedEnvironmentId, environmentChoices);
  return {
    environmentChoices,
    chosenEnvironmentId,
    /** The saved machine is not on this device, or not yet, and applies once it is. */
    savedEnvironmentMissing:
      savedEnvironmentId !== null &&
      resolveSidebarEnvironmentId(savedEnvironmentId, sidebarEnvironmentChoices(environments)) ===
        null,
  };
}
