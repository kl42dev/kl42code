import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const agentSessionScan = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:agent-sessions:scan",
  tag: WS_METHODS.agentSessionsScan,
});
export const agentSessionImport = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:agent-sessions:import",
  tag: WS_METHODS.agentSessionsImport,
});
