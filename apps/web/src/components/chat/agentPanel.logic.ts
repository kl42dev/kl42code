import { selectAgentPanel, type AgentPanelConfig } from "@t3tools/client-runtime/state/agent-panel";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";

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
