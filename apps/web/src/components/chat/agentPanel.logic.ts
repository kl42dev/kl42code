import { useAtomValue } from "@effect/atom-react";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelThreadCosts,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";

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
  const shell = useQuietThreadShell(threadRef);
  return selectAgentPanelThreadCosts(config, projection, shell);
}
