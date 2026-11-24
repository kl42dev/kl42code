import { useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationReadScope,
  isProviderNativeSubagentThread,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useState } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import {
  readOptionalToolkitPolicySummary,
  readThreadToolsCapabilities,
  resolveDirectThreadToolsGate,
  type ThreadToolsDirectReadRequest,
  type ThreadToolsReadBinding,
} from "./agentTools.logic";

export function useLinkedAgentPanel({
  viaEnvironmentId,
  environmentId,
  threadId,
  label,
}: LinkedThreadTarget) {
  const view = peerLinkEnvironment.lastThreadView({
    environmentId: viaEnvironmentId,
    input: { environmentId, threadId },
  });
  const projection = useAtomValue(quietLinkedAgentPanelProjectionAtom(view));
  return {
    panel: selectAgentPanel({ connection: "linked", projection, environmentLabel: label }),
    toolkitPolicySummary: readOptionalToolkitPolicySummary(projection?.thread),
  };
}

export function useMobileAgentPanel(threadRef: ScopedThreadRef, projectPath: string | null) {
  const shell = useQuietThreadShell(threadRef);
  const projection = useQuietThreadStructure(threadRef)?.projection ?? null;
  const environment = useRemoteEnvironmentRuntime(threadRef.environmentId);
  const connection = useSavedRemoteConnection(threadRef.environmentId);
  const hasToolsReadScope = useEnvironmentScope(
    threadRef.environmentId,
    AuthOrchestrationReadScope,
  );
  const toolsReadScopeDenied = useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthOrchestrationReadScope,
  );
  const config = environment?.serverConfig ?? null;
  const environmentLabel =
    connection?.environmentLabel ?? config?.environment.label ?? threadRef.environmentId;
  const panel = selectAgentPanel({
    shell,
    projection,
    config,
    projectPath,
    environmentLabel,
  });
  const thread = projection?.thread ?? shell?.source ?? null;
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
    environmentLabel,
    toolsCapabilities: readThreadToolsCapabilities(config?.environment.capabilities),
    hasToolsReadScope,
    toolsReadScopeDenied,
    collapsedToolsSummary:
      readOptionalToolkitPolicySummary(projection?.thread) ??
      readOptionalToolkitPolicySummary(shell?.source),
    isNativeChild: thread !== null && isProviderNativeSubagentThread(thread),
  };
}

/**
 * Direct read-only thread-tools hook. Package C replaces the post-gate branch with
 * the shared query atom from `@t3tools/client-runtime/state/thread-tools`.
 */
export function useDirectThreadTools(
  request: ThreadToolsDirectReadRequest,
): ThreadToolsReadBinding {
  const [, setRefreshGeneration] = useState(0);
  const gated = resolveDirectThreadToolsGate(request);
  if (gated !== null) return { state: gated };
  return {
    state: { status: "error", reason: "unavailable" },
    refresh: () => setRefreshGeneration((current) => current + 1),
  };
}
