import { isRuntimeModeAbove } from "@t3tools/contracts";
import type { PiDurableExecutionPolicy } from "@t3tools/contracts/piDurableHost";

export function allowsPiDurableExecution(policy: PiDurableExecutionPolicy | undefined) {
  return (
    policy?.fullAccessOptIn === true &&
    policy.runtimeMode === "full-access" &&
    policy.interactionMode === "default" &&
    !isRuntimeModeAbove(policy.runtimeMode, policy.maxRuntimeMode)
  );
}
