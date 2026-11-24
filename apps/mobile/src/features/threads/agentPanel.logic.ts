import { useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationReadScope,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import {
  environmentThreadDetails,
  environmentThreads,
  environmentThreadShells,
} from "../../state/threads";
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
  type NativeChildAttributionThread,
  type ResolvedThreadToolsTarget,
  type ThreadToolsDirectReadRequest,
  type ThreadToolsReadBinding,
} from "./agentTools.logic";

interface ScopedLineageSnapshot {
  readonly threadIndex: ReadonlyMap<ThreadId, NativeChildAttributionThread>;
  readonly archivedThreads: ReadonlyArray<NativeChildAttributionThread>;
}

const EMPTY_SCOPED_LINEAGE: ScopedLineageSnapshot = {
  threadIndex: new Map(),
  archivedThreads: [],
};

const EMPTY_SCOPED_LINEAGE_ATOM = Atom.make<ScopedLineageSnapshot>(EMPTY_SCOPED_LINEAGE).pipe(
  Atom.withLabel("mobile-agent-tools-lineage:empty"),
);

const scopedLineageSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ScopedLineageSnapshot => {
    const threadIndex = get(environmentThreadShells.environmentThreadIndexAtom(environmentId));
    const archivedThreads =
      Option.getOrNull(get(environmentShell.stateValueAtom(environmentId)).snapshot)
        ?.archivedThreads ?? EMPTY_SCOPED_LINEAGE.archivedThreads;
    return { threadIndex, archivedThreads };
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-agent-tools-lineage:${environmentId}`)),
);

function lookupScopedLineageThread(
  environmentId: EnvironmentId,
  id: ThreadId,
  lineage: ScopedLineageSnapshot,
): NativeChildAttributionThread | undefined {
  const fromShell =
    lineage.threadIndex.get(id) ?? lineage.archivedThreads.find((candidate) => candidate.id === id);
  if (fromShell !== undefined) return fromShell;
  // Read an already-mounted parent detail without opening a new detail subscription.
  const detailAtom = environmentThreads.stateAtom(environmentId, id);
  if (!appAtomRegistry.getNodes().has(detailAtom)) return undefined;
  const detailState = AsyncResult.getOrElse(appAtomRegistry.get(detailAtom), () => null);
  const detailThread =
    detailState === null ? null : (Option.getOrNull(detailState.data)?.thread ?? null);
  return detailThread !== null && detailThread.deletedAt === null ? detailThread : undefined;
}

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
  const isNativeChild = thread !== null && isProviderNativeSubagentThread(thread);
  // Subscribe to scoped lineage only for provider-native children, projecting a primitive ID so
  // unrelated streaming shell ticks do not re-render the inspector.
  const resolvedNativeOwnerId = useAtomValue(
    isNativeChild ? scopedLineageSnapshotAtom(threadRef.environmentId) : EMPTY_SCOPED_LINEAGE_ATOM,
    (lineage): ThreadId | null => {
      if (!isNativeChild) return null;
      const resolved = resolveThreadToolsTarget({
        threadId: threadRef.threadId,
        thread,
        lookupThread: (id) => lookupScopedLineageThread(threadRef.environmentId, id, lineage),
      });
      return resolved.kind === "direct" ? resolved.threadId : null;
    },
  );
  const toolsTarget: ResolvedThreadToolsTarget = isNativeChild
    ? resolvedNativeOwnerId === null
      ? { kind: "attribution_unavailable", isNativeChild: true }
      : { kind: "direct", threadId: resolvedNativeOwnerId, isNativeChild: true }
    : resolveThreadToolsTarget({
        threadId: threadRef.threadId,
        thread,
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
  const shellSnapshot = Option.getOrNull(
    appAtomRegistry.get(environmentShell.stateValueAtom(threadRef.environmentId)).snapshot,
  );
  const shellSequence = shell === null ? undefined : shellSnapshot?.snapshotSequence;
  const ownerFallbackSource =
    toolsTarget.kind === "direct" && toolsTarget.isNativeChild && ownerShell === null
      ? lookupScopedLineageThread(
          threadRef.environmentId,
          toolsTarget.threadId,
          appAtomRegistry.get(scopedLineageSnapshotAtom(threadRef.environmentId)),
        )
      : undefined;
  const collapsedToolsSummary =
    toolsTarget.kind === "attribution_unavailable"
      ? undefined
      : toolsTarget.isNativeChild
        ? readOptionalToolkitPolicySummary(ownerShell?.source ?? ownerFallbackSource)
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
