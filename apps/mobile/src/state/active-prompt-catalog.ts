import { createActivePromptCatalogAtomFamily } from "@t3tools/client-runtime/providerSkills";

import { serverEnvironment } from "./server";

export const activePromptCatalog = createActivePromptCatalogAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  listSkills: serverEnvironment.listActivePromptSkills,
});
