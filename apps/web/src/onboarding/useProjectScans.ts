import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useContext, useEffect } from "react";

import { agentSessionScan } from "../state/agentSessions";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { formatEnvironmentQueryError } from "../state/query";

const scanAtom = (environmentId: EnvironmentId) => agentSessionScan({ environmentId, input: {} });
const projectScansAtom = environmentAtomList("web-project-scans", scanAtom);

export function useProjectScans(
  environmentIds: readonly EnvironmentId[],
  { refreshOnMount = false }: { readonly refreshOnMount?: boolean } = {},
) {
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const idsKey = environmentIdsKey(environmentIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new import dialog or computer selection must rescan provider files instead of reusing cached history
  useEffect(() => {
    if (!refreshOnMount) return;
    for (const environmentId of (idsKey === "" ? [] : idsKey.split("\n")) as EnvironmentId[]) {
      registry.refresh(scanAtom(environmentId));
    }
  }, [idsKey, refreshOnMount, registry]);
  const results = useAtomValue(projectScansAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => {
    const result = results[index]!;
    return {
      environmentId,
      data: AsyncResult.getOrElse(result, () => null),
      error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
      isPending: result.waiting || result._tag === "Initial",
      refresh: () => registry.refresh(scanAtom(environmentId)),
    };
  });
}
