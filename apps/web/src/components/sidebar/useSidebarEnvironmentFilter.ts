import { useEnvironments } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarEnvironmentId, sidebarEnvironmentChoices } from "./environmentScope";

/** The machines the sidebar can be filtered to, and the saved choice while it is among them. */
export function useSidebarEnvironmentFilter() {
  const { environments } = useEnvironments();
  const savedEnvironmentId = useUiStateStore((store) => store.sidebarEnvironmentId);
  const environmentChoices = sidebarEnvironmentChoices(environments);
  const chosenEnvironmentId = resolveSidebarEnvironmentId(savedEnvironmentId, environmentChoices);
  return {
    environmentChoices,
    chosenEnvironmentId,
    /** The saved machine is not among the choices, or not yet, and applies once it is. */
    savedEnvironmentMissing: savedEnvironmentId !== null && chosenEnvironmentId === null,
  };
}
