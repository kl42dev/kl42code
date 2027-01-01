import type { ScopedThreadRef } from "@t3tools/contracts";
import { readThreadAccessMode } from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useQuietThreadStructure } from "./use-thread-detail";

export function useThreadAccessMode(shell: EnvironmentThreadShell | null, ref: ScopedThreadRef) {
  const projection = useQuietThreadStructure(shell === null ? ref : null)?.projection;
  const thread = shell ?? projection?.thread;
  return () =>
    thread ? readThreadAccessMode({ ...thread, environmentId: ref.environmentId }) : undefined;
}
