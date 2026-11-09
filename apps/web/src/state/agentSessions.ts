import { WS_METHODS, type AgentSessionScanInput, type EnvironmentId } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

const scanCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:scan-command",
  tag: WS_METHODS.agentSessionsScan,
});

type ScanTarget = { readonly environmentId: EnvironmentId; readonly input: AgentSessionScanInput };
const scanQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:scan",
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
  execute: Effect.fn("AgentSessions.scan")(function* (target: ScanTarget) {
    const registry = yield* AtomRegistry.AtomRegistry;
    const result = yield* Effect.promise(() => scanCommand.run(registry, target));
    if (AsyncResult.isFailure(result)) return yield* Effect.failCause(result.cause);
    return result.value;
  }),
});

export const agentSessionScan = (target: ScanTarget) =>
  scanQuery({ environmentId: target.environmentId, input: target });

export const agentSessionImport = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:agent-sessions:import",
  tag: WS_METHODS.agentSessionsImport,
});
