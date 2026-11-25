import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  createEnvironmentThreadToolsAtoms,
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  resolveThreadToolsTarget,
  selectThreadToolkitPolicySummary,
  type ThreadToolsDirectReadRequest,
  type ThreadToolsLineageLookupRow,
  type ThreadToolsTargetResolution,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import {
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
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
import type { ThreadToolsReadBinding } from "./agentTools.logic";

function parseScopedKey(key: string): ScopedThreadRef {
  const separator = key.indexOf("\u0000");
  return {
    environmentId: key.slice(0, separator) as EnvironmentId,
    threadId: key.slice(separator + 1) as ThreadId,
  };
}

const scopedKey = (ref: ScopedThreadRef): string => `${ref.environmentId}\u0000${ref.threadId}`;

const mobileThreadStructureAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentThreadDetails.quietThreadAtom(ref),
    (entry) => entry?.projection ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-agent-tools:structure:${key}`));
});

const mobileArchivedThreadRowAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentShell.stateValueAtom(ref.environmentId),
    (state) =>
      Option.getOrNull(state.snapshot)?.archivedThreads.find(
        (candidate) => candidate.id === ref.threadId,
      ) ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-agent-tools:archived-row:${key}`));
});

const mobileThreadShellSequenceAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(environmentShell.stateValueAtom(ref.environmentId), (state) =>
    state.threadSequences?.get(ref.threadId),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-agent-tools:shell-sequence:${key}`));
});

const mobileThreadTools = createEnvironmentThreadToolsAtoms(connectionAtomRuntime, {
  serverConfigAtom: serverEnvironment.configValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  threadStructureAtom: (ref) => mobileThreadStructureAtom(scopedKey(ref)),
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  peekWarmThreadStructure: (ref, registry) => {
    const stateAtom = environmentThreads.stateAtom(ref.environmentId, ref.threadId);
    if (!registry.getNodes().has(stateAtom)) return null;
    return registry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null;
  },
  archivedThreadRowAtom: (ref) => mobileArchivedThreadRowAtom(scopedKey(ref)),
  threadSequenceAtom: environmentThreadDetails.threadRowSequenceAtom,
  threadShellSequenceAtom: (ref) => mobileThreadShellSequenceAtom(scopedKey(ref)),
});

interface ScopedLineageSnapshot {
  readonly threadIndex: ReadonlyMap<ThreadId, ThreadToolsLineageLookupRow>;
  readonly archivedThreads: ReadonlyArray<ThreadToolsLineageLookupRow>;
}

const EMPTY_SCOPED_LINEAGE: ScopedLineageSnapshot = {
  threadIndex: new Map(),
  archivedThreads: [],
};

const EMPTY_SCOPED_LINEAGE_ATOM = Atom.make<ScopedLineageSnapshot>(EMPTY_SCOPED_LINEAGE).pipe(
  Atom.withLabel("mobile-agent-tools-lineage:empty"),
);

const EMPTY_SUMMARY_OBSERVATION_ATOM = Atom.make<ToolkitPolicySummaryObservation>(
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
).pipe(Atom.withLabel("mobile-agent-tools-summary:empty"));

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
): ThreadToolsLineageLookupRow | undefined {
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
    toolkitPolicySummary: selectThreadToolkitPolicySummary(projection?.thread),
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
      const resolved = resolveThreadToolsTarget(threadRef.threadId, (id) =>
        id === threadRef.threadId
          ? thread
          : lookupScopedLineageThread(threadRef.environmentId, id, lineage),
      );
      return resolved.kind === "owning_thread" ? resolved.targetThreadId : null;
    },
  );
  const toolsTarget: ThreadToolsTargetResolution = isNativeChild
    ? resolvedNativeOwnerId === null
      ? { kind: "unattributable" }
      : { kind: "owning_thread", targetThreadId: resolvedNativeOwnerId }
    : { kind: "self", targetThreadId: threadRef.threadId };

  // Non-native threads share the exact policy-summary observer with the expanded read;
  // native children read only the warm owner shell without opening a cold owner detail stream.
  const selfSummaryObservation = useAtomValue(
    toolsTarget.kind === "self"
      ? mobileThreadTools.summaryAtom(threadRef)
      : EMPTY_SUMMARY_OBSERVATION_ATOM,
  );
  const ownerShell = useQuietThreadShell(
    toolsTarget.kind === "owning_thread"
      ? { environmentId: threadRef.environmentId, threadId: toolsTarget.targetThreadId }
      : null,
  );
  const ownerFallbackSource =
    toolsTarget.kind === "owning_thread" && ownerShell === null
      ? lookupScopedLineageThread(
          threadRef.environmentId,
          toolsTarget.targetThreadId,
          appAtomRegistry.get(scopedLineageSnapshotAtom(threadRef.environmentId)),
        )
      : undefined;
  const collapsedToolsSummary =
    toolsTarget.kind === "unattributable"
      ? undefined
      : toolsTarget.kind === "owning_thread"
        ? selectThreadToolkitPolicySummary(ownerShell?.source ?? ownerFallbackSource)
        : selfSummaryObservation.summary;
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
    environmentLabel,
    collapsedToolsSummary,
    toolsTarget,
  };
}

export function useDirectThreadTools(
  request: ThreadToolsDirectReadRequest,
): ThreadToolsReadBinding {
  const atom = mobileThreadTools.directAtom(request);
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return { state, refresh };
}
