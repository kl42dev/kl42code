import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts";
import {
  ACTIVE_PROMPT_CATALOG_REFRESH,
  type ActivePromptCatalogState,
  createActivePromptCatalogAtomFamily,
  idleActivePromptCatalog,
} from "@t3tools/client-runtime/providerSkills";

import { serverEnvironment } from "../../state/server";

const activePromptCatalog = createActivePromptCatalogAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  listSkills: serverEnvironment.listActivePromptSkills,
});

/**
 * The environment's skill catalog for a folder while mounted; idle on servers without one.
 * `reload` reads the held lists again; `refresh` has the server reread every provider's list.
 */
export function useActivePromptCatalog(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly enabled: boolean;
}): {
  readonly state: ActivePromptCatalogState;
  readonly reload: () => void;
  readonly refresh: () => void;
} {
  const atom = input.enabled
    ? activePromptCatalog({ environmentId: input.environmentId, cwd: input.cwd })
    : idleActivePromptCatalog;
  const write = useAtomSet(atom);
  return {
    state: useAtomValue(atom),
    reload: useAtomRefresh(atom),
    refresh: () => write(ACTIVE_PROMPT_CATALOG_REFRESH),
  };
}
