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
import * as Option from "effect/Option";
import { useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails } from "../../state/threads";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import {
  readOptionalToolkitPolicySummary,
  readThreadToolsCapabilities,
  resolveDirectThreadToolsGate,
  selectDirectToolkitPolicySummary,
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
  const detailSequence =
    projection === null
      ? undefined
      : appAtomRegistry.get(environmentThreadDetails.sequenceAtom(threadRef));
  const shellSequence =
    shell === null
      ? undefined
      : Option.getOrNull(
          appAtomRegistry.get(environmentShell.stateValueAtom(threadRef.environmentId)).snapshot,
        )?.snapshotSequence;
  const collapsedToolsSummary = selectDirectToolkitPolicySummary({
    detail: projection === null ? null : { thread: projection.thread, sequence: detailSequence },
    shell: shell === null ? null : { source: shell.source, sequence: shellSequence },
  }).summary;
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
    environmentLabel,
    toolsCapabilities: readThreadToolsCapabilities(config?.environment.capabilities),
    hasToolsReadScope,
    toolsReadScopeDenied,
    collapsedToolsSummary,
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
