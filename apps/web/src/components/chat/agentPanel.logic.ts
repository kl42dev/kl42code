import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  createEnvironmentThreadToolsAtoms,
  selectLinkedThreadToolsState,
  selectThreadToolkitPolicySummary,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelThreadCosts,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";

const EMPTY_LINKED_PROJECTION_ATOM = Atom.make(null).pipe(
  Atom.withLabel("web-agent-tools:linked-collapsed"),
);

function parseScopedKey(key: string): ScopedThreadRef {
  const separator = key.indexOf("\u0000");
  return {
    environmentId: key.slice(0, separator) as EnvironmentId,
    threadId: key.slice(separator + 1) as ThreadId,
  };
}

const scopedKey = (ref: ScopedThreadRef): string => `${ref.environmentId}\u0000${ref.threadId}`;

const webThreadStructureAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentThreadDetails.quietThreadAtom(ref),
    (entry) => entry?.projection ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-agent-tools:structure:${key}`));
});

const webWarmThreadStructureAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentThreadDetails.warmQuietThreadAtom(ref),
    (entry) => entry?.projection ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-agent-tools:warm-structure:${key}`));
});

const webArchivedThreadRowAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(
    environmentShell.stateValueAtom(ref.environmentId),
    (state) =>
      Option.getOrNull(state.snapshot)?.archivedThreads.find(
        (candidate) => candidate.id === ref.threadId,
      ) ?? null,
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-agent-tools:archived-row:${key}`));
});

const webThreadShellSequenceAtom = Atom.family((key: string) => {
  const ref = parseScopedKey(key);
  return Atom.map(environmentShell.stateValueAtom(ref.environmentId), (state) =>
    state.threadSequences?.get(ref.threadId),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-agent-tools:shell-sequence:${key}`));
});

const webThreadTools = createEnvironmentThreadToolsAtoms(connectionAtomRuntime, {
  serverConfigAtom: serverEnvironment.configValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  threadStructureAtom: (ref) => webThreadStructureAtom(scopedKey(ref)),
  warmThreadStructureAtom: (ref) => webWarmThreadStructureAtom(scopedKey(ref)),
  warmThreadDeletedAtom: environmentThreadDetails.warmDeletedAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  archivedThreadRowAtom: (ref) => webArchivedThreadRowAtom(scopedKey(ref)),
  threadSequenceAtom: environmentThreadDetails.threadRowSequenceAtom,
  warmThreadSequenceAtom: environmentThreadDetails.warmThreadRowSequenceAtom,
  threadShellSequenceAtom: (ref) => webThreadShellSequenceAtom(scopedKey(ref)),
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
  return selectAgentPanel({ connection: "linked", projection, environmentLabel: label });
}

export function useWebAgentPanel(input: {
  readonly threadRef: ScopedThreadRef;
  readonly config: AgentPanelConfig | null;
  readonly projectPath: string | null;
  readonly environmentLabel: string;
}) {
  const projection = useQuietThreadProjection(input.threadRef)?.projection ?? null;
  const shell = useQuietThreadShell(input.threadRef);
  return selectAgentPanel({
    projection,
    shell,
    config: input.config,
    projectPath: input.projectPath,
    environmentLabel: input.environmentLabel,
  });
}

export function useWebAgentPanelThreadCosts(
  threadRef: ScopedThreadRef,
  config: Pick<AgentPanelConfig, "environment"> | null,
) {
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  return selectAgentPanelThreadCosts(config, projection);
}

export function useWebAgentTools(
  threadRef: ScopedThreadRef,
  expanded: boolean,
): {
  readonly state: ThreadToolsReadState;
  readonly refresh: () => void;
} {
  const atom = webThreadTools.directAtom({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded,
  });
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return { state, refresh };
}

export function useLinkedAgentTools(
  target: LinkedThreadTarget,
  expanded: boolean,
): ThreadToolsReadState {
  const view = expanded
    ? peerLinkEnvironment.lastThreadView({
        environmentId: target.viaEnvironmentId,
        input: { environmentId: target.environmentId, threadId: target.threadId },
      })
    : null;
  const projection = useAtomValue(
    view === null ? EMPTY_LINKED_PROJECTION_ATOM : quietLinkedAgentPanelProjectionAtom(view),
  );
  return selectLinkedThreadToolsState({
    expanded,
    summary: selectThreadToolkitPolicySummary(projection?.thread),
  });
}
