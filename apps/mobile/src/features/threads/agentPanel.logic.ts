import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  createEnvironmentThreadToolsAtoms,
  selectThreadToolkitPolicySummary,
  type ThreadToolsDirectReadRequest,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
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

const mobileWarmThreadStructureAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentThreadDetails.warmQuietThreadAtom(ref),
    (entry) => entry?.projection ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-agent-tools:warm-structure:${key}`));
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
  warmThreadStructureAtom: (ref) => mobileWarmThreadStructureAtom(scopedKey(ref)),
  warmThreadDeletedAtom: environmentThreadDetails.warmDeletedAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  archivedThreadRowAtom: (ref) => mobileArchivedThreadRowAtom(scopedKey(ref)),
  threadSequenceAtom: environmentThreadDetails.threadRowSequenceAtom,
  warmThreadSequenceAtom: environmentThreadDetails.warmThreadRowSequenceAtom,
  threadShellSequenceAtom: (ref) => mobileThreadShellSequenceAtom(scopedKey(ref)),
});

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
  // Share the controller's owner target and policy-summary observer with expanded reads
  // without opening cold owner detail streams.
  const toolsTarget = useAtomValue(mobileThreadTools.targetAtom(threadRef));
  const collapsedToolsSummary = useAtomValue(mobileThreadTools.summaryAtom(threadRef)).summary;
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
