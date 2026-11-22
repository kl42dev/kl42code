import { selectAgentPanel } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useQuietThreadShell } from "../../state/entities";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

export function useMobileAgentPanel(threadRef: ScopedThreadRef, projectPath: string | null) {
  const shell = useQuietThreadShell(threadRef);
  const projection = useQuietThreadStructure(threadRef)?.projection ?? null;
  const environment = useRemoteEnvironmentRuntime(threadRef.environmentId);
  const connection = useSavedRemoteConnection(threadRef.environmentId);
  const config = environment?.serverConfig ?? null;
  const panel = selectAgentPanel({
    shell,
    projection,
    config,
    projectPath,
    environmentLabel:
      connection?.environmentLabel ?? config?.environment.label ?? threadRef.environmentId,
  });
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
  };
}
