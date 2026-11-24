import { useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import {
  readOptionalToolkitPolicySummary,
  resolveDirectToolsReadiness,
  resolveThreadToolsCapability,
  resolveThreadToolsGrant,
  resolveThreadToolsTarget,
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
  const threadIndex = appAtomRegistry.get(
    environmentThreadShells.environmentThreadIndexAtom(threadRef.environmentId),
  );
  const toolsTarget = resolveThreadToolsTarget({
    threadId: threadRef.threadId,
    thread,
    lookupThread: (id) => threadIndex.get(id),
  });
  // Native children read collapsed summary from the already-warm owner shell without opening a new detail subscription.
  const ownerShell = useQuietThreadShell(
    toolsTarget.kind === "direct" && toolsTarget.isNativeChild
      ? { environmentId: threadRef.environmentId, threadId: toolsTarget.threadId }
      : null,
  );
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
  const collapsedToolsSummary =
    toolsTarget.kind === "attribution_unavailable"
      ? undefined
      : toolsTarget.isNativeChild
        ? readOptionalToolkitPolicySummary(ownerShell?.source)
        : selectDirectToolkitPolicySummary({
            detail:
              projection === null ? null : { thread: projection.thread, sequence: detailSequence },
            shell: shell === null ? null : { source: shell.source, sequence: shellSequence },
          }).summary;
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
    environmentLabel,
    collapsedToolsSummary,
    toolsTarget,
  };
}

/**
 * Direct read-only thread-tools hook. When Package C's `@t3tools/client-runtime/state/thread-tools`
 * is composed, replace this entire body (including capability/grant discovery) with C's shared
 * `directAtom(request)` and `registry.refresh(atom)`.
 */
export function useDirectThreadTools(
  request: ThreadToolsDirectReadRequest,
): ThreadToolsReadBinding {
  const [, setRefreshGeneration] = useState(0);
  // Passing null while collapsed keeps Tools free of extra config/session subscriptions.
  const activeEnvironmentId = request.expanded ? request.environmentId : null;
  const serverConfig = useEnvironmentServerConfig(activeEnvironmentId);
  const hasReadScope = useEnvironmentScope(activeEnvironmentId, AuthOrchestrationReadScope);
  const readScopeDenied = useEnvironmentScopeDenied(
    activeEnvironmentId,
    AuthOrchestrationReadScope,
  );
  const readiness = resolveDirectToolsReadiness({
    expanded: request.expanded,
    capability: resolveThreadToolsCapability(serverConfig),
    grant: resolveThreadToolsGrant({ hasReadScope, readScopeDenied }),
  });
  if (readiness !== null) return { state: readiness };
  return {
    state: { status: "error", reason: "unavailable" },
    refresh: () => setRefreshGeneration((current) => current + 1),
  };
}
