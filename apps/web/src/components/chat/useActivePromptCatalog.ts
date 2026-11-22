import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts";
import {
  type ActivePromptCatalogState,
  createActivePromptCatalogAtomFamily,
} from "@t3tools/client-runtime/providerSkills";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";

const activePromptCatalog = createActivePromptCatalogAtomFamily({
  listSkills: serverEnvironment.listActivePromptSkills,
});

const idleCatalogAtom: Atom.Atom<ActivePromptCatalogState> = Atom.make<ActivePromptCatalogState>({
  catalog: null,
  loading: false,
  failed: false,
}).pipe(Atom.withLabel("active-prompt-catalog:idle"));

/** The environment's skill catalog for a folder while mounted; idle on servers without one. */
export function useActivePromptCatalog(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly enabled: boolean;
}): { readonly state: ActivePromptCatalogState; readonly reload: () => void } {
  const atom = input.enabled
    ? activePromptCatalog({ environmentId: input.environmentId, cwd: input.cwd })
    : idleCatalogAtom;
  return { state: useAtomValue(atom), reload: useAtomRefresh(atom) };
}
