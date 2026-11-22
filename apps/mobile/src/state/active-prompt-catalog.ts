import {
  type ActivePromptCatalogState,
  createActivePromptCatalogAtomFamily,
} from "@t3tools/client-runtime/providerSkills";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "./server";

export const activePromptCatalog = createActivePromptCatalogAtomFamily({
  listSkills: serverEnvironment.listActivePromptSkills,
});

/** For servers without the catalog, or a connection that may not list skills. */
export const idleActivePromptCatalog: Atom.Atom<ActivePromptCatalogState> =
  Atom.make<ActivePromptCatalogState>({ catalog: null, loading: false, failed: false }).pipe(
    Atom.withLabel("active-prompt-catalog:idle"),
  );
