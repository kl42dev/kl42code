import { useEnvironments } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarEnvironmentId, sidebarEnvironmentChoices } from "./environmentScope";

/** The machines the sidebar can be filtered to, and the saved choice while it is among them. */
export function useSidebarEnvironmentFilter() {
  const { environments } = useEnvironments();
  const savedEnvironmentId = useUiStateStore((store) => store.sidebarEnvironmentId);
  const environmentChoices = sidebarEnvironmentChoices(environments);
  return {
    environmentChoices,
    chosenEnvironmentId: resolveSidebarEnvironmentId(savedEnvironmentId, environmentChoices),
  };
}
