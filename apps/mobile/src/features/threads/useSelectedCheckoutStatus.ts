import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";

/** Git status of an existing checkout picked for a new task, so a detached HEAD can be labelled. */
export function useSelectedCheckoutStatus(
  environmentId: EnvironmentId | null,
  worktreePath: string | null,
) {
  return useEnvironmentQuery(
    environmentId !== null && worktreePath !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: worktreePath } })
      : null,
  );
}
