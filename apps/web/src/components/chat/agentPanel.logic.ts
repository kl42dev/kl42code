import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelThreadCosts,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  canReturnFocusTo,
  requestWorkspaceContentFocus,
  requestWorkspaceFocus,
} from "../../lib/workspaceFocus";
import {
  AGENT_TASKS_HEADING_SELECTOR,
  rightPanelHostRef,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";

const agentPanelOpeners = new Map<string, WeakRef<HTMLElement>>();

export function rememberAgentPanelOpener(ref: ScopedThreadRef, opener: HTMLElement | null) {
  const key = scopedThreadKey(rightPanelHostRef(ref));
  if (opener === null || opener === document.body) {
    agentPanelOpeners.delete(key);
    return;
  }
  agentPanelOpeners.set(key, new WeakRef(opener));
}

export function restoreAgentPanelOpener(ref: ScopedThreadRef) {
  const key = scopedThreadKey(rightPanelHostRef(ref));
  const opener = agentPanelOpeners.get(key)?.deref() ?? null;
  agentPanelOpeners.delete(key);
  if (opener !== null && canReturnFocusTo(opener)) {
    opener.focus({ preventScroll: true });
    return;
  }
  requestWorkspaceContentFocus();
}

export function openAgentTasks(ref: ScopedThreadRef) {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (active !== null && active.closest('[data-workspace-area="panel"]') === null) {
    rememberAgentPanelOpener(ref, active);
  }
  useRightPanelStore.getState().openAgentSection(ref, "tasks");
  // Overrides the generic panel-area focus request queued by rightPanelStore subscribers.
  requestWorkspaceFocus({ area: "panel", selector: AGENT_TASKS_HEADING_SELECTOR });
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
